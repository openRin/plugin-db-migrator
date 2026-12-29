import type { InferOutput } from "@openrin/contracts";
import { Router, type RouterContext } from "@openrin/contracts/router";
import type { ServerEnv } from "@openrin/server";
import { requirePermission } from "@openrin/server/auth";
import { resolveAllD1Bindings, resolveTaskQueue } from "@openrin/server/bindings";
import { skipD1Bookmark } from "@openrin/server/d1-session";
import { AppError, localizedErrorPayload, validateJson } from "@openrin/server/errors";
import { enqueueTask, requireTaskQueue } from "@openrin/server/task-queue";
import {
  assertDistinctPhysicalDatabases,
  clearMigrationJob,
  isD1ReadOnlyOrQuotaError,
  readMigrationJob,
  writeMigrationJob,
} from "./engine.ts";
import { registerDbMigratorServerErrors } from "./errors.ts";
import { introspectDatabase, introspectDropStatements, summarizeBinding } from "./schema.ts";
import {
  type DbBindingSummaryDTO,
  type DbMigrationJobDTO,
  type DbMigratorStatusResponse,
  StartDbMigrationSchema,
  TASK_PREPARE,
} from "./types.ts";

async function d1QuotaResponse(c: RouterContext<ServerEnv>) {
  skipD1Bookmark(c);
  return c.json(
    await localizedErrorPayload(c, "SERVICE_UNAVAILABLE", "common.d1QuotaExceeded"),
    503,
    { "X-Rin-Degraded": "d1-write-quota" },
  );
}

export function createDbMigratorRoutes() {
  registerDbMigratorServerErrors();
  const app = new Router<ServerEnv>();
  app.use("*", requirePermission("site:manage"));

  app.get("/status", async (c) => {
    try {
      const detected = resolveAllD1Bindings(c.env);
      const light = c.req.query("light") === "1" || c.req.query("light") === "true";

      const [bindings, job] = await Promise.all([
        light
          ? Promise.resolve(
              detected.map(
                (item): DbBindingSummaryDTO => ({
                  bindingName: item.bindingName,
                  isPrimary: item.isPrimary,
                  tableCount: -1,
                  totalRows: -1,
                }),
              ),
            )
          : Promise.all(
              detected.map(async (item): Promise<DbBindingSummaryDTO> => {
                try {
                  const summary = await summarizeBinding(item.binding);
                  return {
                    bindingName: item.bindingName,
                    isPrimary: item.isPrimary,
                    tableCount: summary.tableCount,
                    totalRows: summary.totalRows,
                  };
                } catch (err) {
                  console.warn(
                    `[db-migrator] Failed to summarize D1 binding "${item.bindingName}":`,
                    err,
                  );
                  return {
                    bindingName: item.bindingName,
                    isPrimary: item.isPrimary,
                    tableCount: -1,
                    totalRows: -1,
                    error: err instanceof Error ? err.message : String(err),
                  };
                }
              }),
            ),
        readMigrationJob(c.get("rawDb")),
      ]);

      return c.json({
        bindings,
        queueBound: Boolean(resolveTaskQueue(c.env)),
        job,
      } satisfies DbMigratorStatusResponse);
    } catch (err) {
      if (isD1ReadOnlyOrQuotaError(err)) {
        console.warn("[db-migrator] GET /status degraded due to D1 quota/read-only:", err);
        return d1QuotaResponse(c);
      }
      throw err;
    }
  });

  app.post(
    "/start",
    validateJson(StartDbMigrationSchema, "dbMigrator.invalidPayload"),
    async (c) => {
      try {
        requireTaskQueue(c.env);
        const input = c.req.valid<InferOutput<typeof StartDbMigrationSchema>>("json");
        const detected = resolveAllD1Bindings(c.env);
        if (detected.length < 2) {
          throw new AppError("BAD_REQUEST", 400, "dbMigrator.needTwoDatabases");
        }
        if (input.sourceBinding === input.targetBinding) {
          throw new AppError("BAD_REQUEST", 400, "dbMigrator.sameBinding");
        }

        const source = detected.find((b) => b.bindingName === input.sourceBinding);
        if (!source) {
          throw new AppError("BAD_REQUEST", 400, "dbMigrator.bindingNotFound", {
            params: { name: input.sourceBinding },
          });
        }
        const target = detected.find((b) => b.bindingName === input.targetBinding);
        if (!target) {
          throw new AppError("BAD_REQUEST", 400, "dbMigrator.bindingNotFound", {
            params: { name: input.targetBinding },
          });
        }

        const existingJob = await readMigrationJob(c.get("rawDb"));
        if (existingJob?.status === "running") {
          throw new AppError("CONFLICT", 409, "dbMigrator.jobAlreadyRunning");
        }

        await assertDistinctPhysicalDatabases(source.binding, target.binding);

        const overwriteTarget = Boolean(input.overwriteTarget);
        if (!overwriteTarget) {
          const targetSummary = await summarizeBinding(target.binding);
          if (targetSummary.tableCount > 0 || targetSummary.totalRows > 0) {
            throw new AppError("CONFLICT", 409, "dbMigrator.targetNotEmpty");
          }
        }

        const [sourceSchema, targetDropStatements] = await Promise.all([
          introspectDatabase(source.binding),
          overwriteTarget ? introspectDropStatements(target.binding) : Promise.resolve(null),
        ]);

        const nowIso = new Date().toISOString();
        const job: DbMigrationJobDTO = {
          id: crypto.randomUUID(),
          sourceBinding: source.bindingName,
          targetBinding: target.bindingName,
          overwriteTarget,
          status: "running",
          phase: "preparing",
          totalTables: sourceSchema.tables.length,
          totalRows: sourceSchema.totalRows,
          copiedRows: 0,
          ddlStatements: sourceSchema.ddlStatements,
          dropStatements: targetDropStatements ?? sourceSchema.dropStatements,
          tables: sourceSchema.tables.map((t) => ({
            ...t,
            copiedRows: 0,
            targetRows: null,
            verified: false,
          })),
          error: null,
          startedAt: nowIso,
          updatedAt: nowIso,
          finishedAt: null,
        };

        await writeMigrationJob(c.get("rawDb"), job);
        await enqueueTask(c.env, {
          type: TASK_PREPARE,
          data: { jobId: job.id, stepIndex: 0 },
        });

        return c.json({ ok: true, job }, 202);
      } catch (err) {
        if (isD1ReadOnlyOrQuotaError(err)) {
          console.warn("[db-migrator] POST /start degraded due to D1 quota/read-only:", err);
          return d1QuotaResponse(c);
        }
        throw err;
      }
    },
  );

  app.post("/cancel", async (c) => {
    try {
      const rawDb = c.get("rawDb");
      const job = await readMigrationJob(rawDb);
      if (job?.status !== "running") {
        return c.json({ ok: true, job });
      }
      const nowIso = new Date().toISOString();
      const cancelled: DbMigrationJobDTO = {
        ...job,
        status: "cancelled",
        phase: "cancelled",
        updatedAt: nowIso,
        finishedAt: nowIso,
      };
      await writeMigrationJob(rawDb, cancelled);
      return c.json({ ok: true, job: cancelled });
    } catch (err) {
      if (isD1ReadOnlyOrQuotaError(err)) {
        console.warn("[db-migrator] POST /cancel degraded due to D1 quota/read-only:", err);
        return d1QuotaResponse(c);
      }
      throw err;
    }
  });

  app.delete("/job", async (c) => {
    try {
      const rawDb = c.get("rawDb");
      const job = await readMigrationJob(rawDb);
      if (job?.status === "running") {
        throw new AppError("CONFLICT", 409, "dbMigrator.jobAlreadyRunning");
      }
      await clearMigrationJob(rawDb);
      return c.json({ ok: true });
    } catch (err) {
      if (isD1ReadOnlyOrQuotaError(err)) {
        console.warn("[db-migrator] DELETE /job degraded due to D1 quota/read-only:", err);
        return d1QuotaResponse(c);
      }
      throw err;
    }
  });

  return app;
}
