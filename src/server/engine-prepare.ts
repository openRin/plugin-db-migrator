import type { RinEnv } from "@openrin/server";
import { AppError } from "@openrin/server/errors";
import { enqueueTask } from "@openrin/server/task-queue";
import {
  failJob,
  prepareWriteMigrationJob,
  readMigrationJob,
  resolveDbByName,
  writeMigrationJob,
} from "./engine-job.ts";
import {
  DB_MIGRATOR_JOB_KEY,
  type DbMigrationJobDTO,
  TASK_COPY_CHUNK,
  TASK_PREPARE,
  TASK_VERIFY,
} from "./types.ts";

const DDL_CHUNK_SIZE = 8;
const DROP_SITE_SETTINGS_RE =
  /^DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:"site_settings"|`site_settings`|\[site_settings\]|site_settings\b)\s*;?$/i;
const CREATE_SITE_SETTINGS_RE =
  /^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"site_settings"|`site_settings`|\[site_settings\]|site_settings\b)(?=\s|\(|$)/i;

const CREATE_TRIGGER_RE = /^CREATE\s+(?:TEMP(?:ORARY)?\s+)?TRIGGER\b/i;

interface PreparePlan {
  allSteps: string[];
  triggerStatements: string[];
  recreateSiteSettingsInline: boolean;
  clearSiteSettingsAtEnd: boolean;
}

function splitTriggerStatements(ddl: readonly string[]): {
  nonTriggerDdl: string[];
  triggerStatements: string[];
} {
  const nonTriggerDdl: string[] = [];
  const triggerStatements: string[] = [];
  for (const sql of ddl) {
    if (CREATE_TRIGGER_RE.test(sql.trim())) {
      triggerStatements.push(sql);
    } else {
      nonTriggerDdl.push(sql);
    }
  }
  return { nonTriggerDdl, triggerStatements };
}

function buildPreparePlan(job: DbMigrationJobDTO, isPrimaryTarget: boolean): PreparePlan {
  const { nonTriggerDdl, triggerStatements } = splitTriggerStatements(job.ddlStatements);
  if (!job.overwriteTarget) {
    return {
      allSteps: nonTriggerDdl,
      triggerStatements,
      recreateSiteSettingsInline: false,
      clearSiteSettingsAtEnd: false,
    };
  }
  if (!isPrimaryTarget) {
    return {
      allSteps: [...job.dropStatements, ...nonTriggerDdl],
      triggerStatements,
      recreateSiteSettingsInline: false,
      clearSiteSettingsAtEnd: false,
    };
  }

  const dropsSiteSettings = job.dropStatements.some((sql) =>
    DROP_SITE_SETTINGS_RE.test(sql.trim()),
  );
  const createsSiteSettings = nonTriggerDdl.some((sql) => CREATE_SITE_SETTINGS_RE.test(sql.trim()));
  const dropSteps = dropsSiteSettings
    ? job.dropStatements.filter((sql) => !DROP_SITE_SETTINGS_RE.test(sql.trim()))
    : job.dropStatements;

  return {
    allSteps: [...dropSteps, ...nonTriggerDdl],
    triggerStatements,
    recreateSiteSettingsInline: dropsSiteSettings && createsSiteSettings,
    clearSiteSettingsAtEnd: dropsSiteSettings && !createsSiteSettings,
  };
}

export async function handlePrepareTask(
  env: RinEnv,
  data: Record<string, unknown>,
  isFinalAttempt: boolean,
): Promise<void> {
  const job = await readMigrationJob(env.DB);
  if (job?.status !== "running" || (data.jobId && job.id !== data.jobId)) {
    return;
  }

  try {
    const targetDb = resolveDbByName(env, job.targetBinding);
    if (!targetDb) {
      throw new AppError("BAD_REQUEST", 400, "dbMigrator.bindingNotFound", {
        params: { name: job.targetBinding },
      });
    }

    const isPrimaryTarget = targetDb === env.DB || job.targetBinding === "DB";
    const plan = buildPreparePlan(job, isPrimaryTarget);
    const phaseStep = Number(data.stepIndex ?? 0);
    const slice = plan.allSteps.slice(phaseStep, phaseStep + DDL_CHUNK_SIZE);
    const nextStep = phaseStep + slice.length;
    const hasMorePrepare = nextStep < plan.allSteps.length;
    const firstNonEmptyIdx = hasMorePrepare ? -1 : job.tables.findIndex((t) => t.sourceRows > 0);
    const nowIso = new Date().toISOString();

    const nextJob: DbMigrationJobDTO = hasMorePrepare
      ? { ...job, updatedAt: nowIso }
      : firstNonEmptyIdx === -1
        ? {
            ...job,
            phase: "verifying",
            ddlStatements: [],
            dropStatements: [],
            updatedAt: nowIso,
          }
        : {
            ...job,
            phase: "copying",
            ddlStatements: plan.triggerStatements,
            dropStatements: [],
            updatedAt: nowIso,
          };

    const stmts: D1PreparedStatement[] = [];
    let persistedJobInBatch = false;

    for (const sql of slice) {
      if (plan.recreateSiteSettingsInline && CREATE_SITE_SETTINGS_RE.test(sql.trim())) {
        // Primary DB stores active job state in site_settings; drop, recreate, and re-persist atomically.
        stmts.push(targetDb.prepare('DROP TABLE IF EXISTS "site_settings"'));
        stmts.push(targetDb.prepare(sql));
        stmts.push(prepareWriteMigrationJob(targetDb, nextJob));
        persistedJobInBatch = true;
      } else {
        stmts.push(targetDb.prepare(sql));
      }
    }

    if (!hasMorePrepare && plan.clearSiteSettingsAtEnd) {
      stmts.push(
        targetDb.prepare('DELETE FROM "site_settings" WHERE key != ?').bind(DB_MIGRATOR_JOB_KEY),
      );
      stmts.push(prepareWriteMigrationJob(targetDb, nextJob));
      persistedJobInBatch = true;
    }

    if (!hasMorePrepare && firstNonEmptyIdx === -1 && plan.triggerStatements.length > 0) {
      for (const trigSql of plan.triggerStatements) {
        stmts.push(targetDb.prepare(trigSql));
      }
    }

    if (stmts.length === 1) await stmts[0]!.run();
    else if (stmts.length > 1) await targetDb.batch(stmts);

    if (!persistedJobInBatch) {
      await writeMigrationJob(env.DB, nextJob);
    }

    if (hasMorePrepare) {
      await enqueueTask(env, {
        type: TASK_PREPARE,
        data: { jobId: job.id, stepIndex: nextStep },
      });
      return;
    }

    if (firstNonEmptyIdx === -1) {
      await enqueueTask(env, { type: TASK_VERIFY, data: { jobId: job.id, tableIndex: 0 } });
      return;
    }

    await enqueueTask(env, {
      type: TASK_COPY_CHUNK,
      data: {
        jobId: job.id,
        tableIndex: firstNonEmptyIdx,
        lastRowId: null,
        offset: 0,
        lastPkValues: null,
      },
    });
  } catch (err) {
    if (isFinalAttempt) {
      await failJob(env.DB, job, err);
      return;
    }
    throw err;
  }
}
