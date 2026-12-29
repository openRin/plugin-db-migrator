import type { RinEnv } from "@openrin/server";
import { AppError } from "@openrin/server/errors";
import { enqueueTask } from "@openrin/server/task-queue";
import { buildCopyStatements, buildSelectChunkQuery } from "./engine-copy.ts";
import {
  assertDistinctPhysicalDatabases,
  clearMigrationJob,
  estimateRowBytes,
  handleTaskFailure,
  isD1ReadOnlyOrQuotaError,
  readJobForTask,
  readMigrationJob,
  resolveDbByName,
  writeMigrationJob,
} from "./engine-job.ts";
import { handlePrepareTask } from "./engine-prepare.ts";
import { countTableRows, prepareCountTableRows } from "./schema.ts";
import { TASK_COPY_CHUNK, TASK_VERIFY } from "./types.ts";

export {
  assertDistinctPhysicalDatabases,
  clearMigrationJob,
  handlePrepareTask,
  isD1ReadOnlyOrQuotaError,
  readMigrationJob,
  writeMigrationJob,
};

const COPY_ROW_LIMIT = 100;
const COPY_PAYLOAD_BUDGET_BYTES = 256 * 1024;
const D1_MAX_BIND_PARAMS = 99;
const VERIFY_TABLE_CHUNK = 8;

export async function handleCopyChunkTask(
  env: RinEnv,
  data: Record<string, unknown>,
  isFinalAttempt: boolean,
): Promise<void> {
  const job = await readJobForTask(env.DB, TASK_COPY_CHUNK);
  if (job?.status !== "running" || (data.jobId && job.id !== data.jobId)) {
    return;
  }

  try {
    const sourceDb = resolveDbByName(env, job.sourceBinding);
    const targetDb = resolveDbByName(env, job.targetBinding);
    if (!sourceDb || !targetDb) {
      throw new AppError("BAD_REQUEST", 400, "dbMigrator.bindingNotFound", {
        params: { name: !sourceDb ? job.sourceBinding : job.targetBinding },
      });
    }

    let tableIndex = Math.max(0, Number(data.tableIndex ?? 0));
    while (tableIndex < job.tables.length && job.tables[tableIndex]!.sourceRows === 0) {
      tableIndex += 1;
    }

    const nowIso = new Date().toISOString();
    if (tableIndex >= job.tables.length) {
      if (job.ddlStatements.length > 0) {
        const trigStmts = job.ddlStatements.map((sql) => targetDb.prepare(sql));
        if (trigStmts.length === 1) await trigStmts[0]!.run();
        else await targetDb.batch(trigStmts);
      }
      await writeMigrationJob(env.DB, {
        ...job,
        phase: "verifying",
        ddlStatements: [],
        updatedAt: nowIso,
      });
      await enqueueTask(env, { type: TASK_VERIFY, data: { jobId: job.id, tableIndex: 0 } });
      return;
    }

    const table = job.tables[tableIndex]!;
    const lastRowId =
      typeof data.lastRowId === "number" && Number.isFinite(data.lastRowId) ? data.lastRowId : null;
    const offset = Math.max(0, Number(data.offset ?? 0));
    const pkCols = table.pkColumns ?? [];
    const useKeysetPk = !table.hasRowId && pkCols.length > 0;
    const lastPkValues =
      useKeysetPk && Array.isArray(data.lastPkValues) && data.lastPkValues.length === pkCols.length
        ? data.lastPkValues
        : null;
    const isSiteSettings = table.name === "site_settings";
    const selectQuery = buildSelectChunkQuery(
      table,
      isSiteSettings,
      lastRowId,
      offset,
      lastPkValues,
      COPY_ROW_LIMIT,
    );
    const res = await sourceDb
      .prepare(selectQuery.sql)
      .bind(...selectQuery.args)
      .all<Record<string, unknown>>();
    const rows = res.results ?? [];

    const selectedRows: Array<Record<string, unknown>> = [];
    let payloadBytes = 0;
    for (const row of rows) {
      const rowBytes = estimateRowBytes(row);
      if (selectedRows.length > 0 && payloadBytes + rowBytes > COPY_PAYLOAD_BUDGET_BYTES) {
        break;
      }
      selectedRows.push(row);
      payloadBytes += rowBytes;
    }

    if (selectedRows.length > 0) {
      const stmts = buildCopyStatements(targetDb, table, selectedRows, D1_MAX_BIND_PARAMS);
      await targetDb.batch(stmts);
    }

    const updatedTables = job.tables.map((t, idx) =>
      idx === tableIndex ? { ...t, copiedRows: t.copiedRows + selectedRows.length } : t,
    );
    const copiedRows = updatedTables.reduce((sum, t) => sum + t.copiedRows, 0);
    const hitEndOfTable = rows.length < COPY_ROW_LIMIT && selectedRows.length === rows.length;

    if (!hitEndOfTable && selectedRows.length > 0) {
      const lastRow = selectedRows[selectedRows.length - 1]!;
      const nextLastRowId = table.hasRowId
        ? typeof lastRow.__rin_rowid === "number" || typeof lastRow.__rin_rowid === "string"
          ? Number(lastRow.__rin_rowid)
          : lastRowId
        : null;
      const nextOffset = table.hasRowId ? 0 : offset + selectedRows.length;
      const nextLastPkValues = useKeysetPk ? pkCols.map((c) => lastRow[c] ?? null) : null;
      await writeMigrationJob(env.DB, {
        ...job,
        tables: updatedTables,
        copiedRows,
        updatedAt: nowIso,
      });
      await enqueueTask(env, {
        type: TASK_COPY_CHUNK,
        data: {
          jobId: job.id,
          tableIndex,
          lastRowId: nextLastRowId,
          offset: nextOffset,
          lastPkValues: nextLastPkValues,
        },
      });
      return;
    }

    let nextIdx = tableIndex + 1;
    while (nextIdx < updatedTables.length && updatedTables[nextIdx]!.sourceRows === 0) nextIdx += 1;
    if (nextIdx < updatedTables.length) {
      await writeMigrationJob(env.DB, {
        ...job,
        tables: updatedTables,
        copiedRows,
        updatedAt: nowIso,
      });
      await enqueueTask(env, {
        type: TASK_COPY_CHUNK,
        data: {
          jobId: job.id,
          tableIndex: nextIdx,
          lastRowId: null,
          offset: 0,
          lastPkValues: null,
        },
      });
      return;
    }

    if (job.ddlStatements.length > 0) {
      const trigStmts = job.ddlStatements.map((sql) => targetDb.prepare(sql));
      if (trigStmts.length === 1) await trigStmts[0]!.run();
      else await targetDb.batch(trigStmts);
    }

    await writeMigrationJob(env.DB, {
      ...job,
      phase: "verifying",
      ddlStatements: [],
      tables: updatedTables,
      copiedRows,
      updatedAt: nowIso,
    });
    await enqueueTask(env, { type: TASK_VERIFY, data: { jobId: job.id, tableIndex: 0 } });
  } catch (err) {
    await handleTaskFailure(env.DB, job, TASK_COPY_CHUNK, err, isFinalAttempt);
  }
}

export async function handleVerifyTask(
  env: RinEnv,
  data: Record<string, unknown>,
  isFinalAttempt: boolean,
): Promise<void> {
  const job = await readJobForTask(env.DB, TASK_VERIFY);
  if (job?.status !== "running" || (data.jobId && job.id !== data.jobId)) {
    return;
  }

  try {
    const sourceDb = resolveDbByName(env, job.sourceBinding);
    const targetDb = resolveDbByName(env, job.targetBinding);
    if (!sourceDb || !targetDb) {
      throw new AppError("BAD_REQUEST", 400, "dbMigrator.bindingNotFound", {
        params: { name: !sourceDb ? job.sourceBinding : job.targetBinding },
      });
    }

    const startIdx = Math.max(0, Number(data.tableIndex ?? 0));
    const endIdx = Math.min(job.tables.length, startIdx + VERIFY_TABLE_CHUNK);
    const updatedTables = [...job.tables];
    const slice = updatedTables.slice(startIdx, endIdx);

    if (slice.length > 0) {
      const srcCountStmts = slice.map((tbl) => prepareCountTableRows(sourceDb, tbl.name));
      const tgtCountStmts = slice.map((tbl) => prepareCountTableRows(targetDb, tbl.name));
      const [srcResults, tgtResults] = await Promise.all([
        sourceDb.batch<{ cnt?: number }>(srcCountStmts),
        targetDb.batch<{ cnt?: number }>(tgtCountStmts).catch((err) => {
          if (isD1ReadOnlyOrQuotaError(err)) {
            throw err;
          }
          return null;
        }),
      ]);
      const tgtCounts = tgtResults
        ? tgtResults.map((res) => Number(res.results?.[0]?.cnt ?? 0))
        : await Promise.all(
            slice.map((tbl) =>
              countTableRows(targetDb, tbl.name).catch((err) => {
                if (isD1ReadOnlyOrQuotaError(err)) {
                  throw err;
                }
                return -1;
              }),
            ),
          );

      for (let i = 0; i < slice.length; i += 1) {
        const tbl = updatedTables[startIdx + i]!;
        const srcCount = Number(srcResults[i]?.results?.[0]?.cnt ?? 0);
        const tgtCount = tgtCounts[i] ?? -1;
        updatedTables[startIdx + i] = {
          ...tbl,
          sourceRows: srcCount,
          targetRows: tgtCount,
          verified: tgtCount === srcCount,
        };
      }
    }

    const nowIso = new Date().toISOString();
    if (endIdx < updatedTables.length) {
      await writeMigrationJob(env.DB, { ...job, tables: updatedTables, updatedAt: nowIso });
      await enqueueTask(env, { type: TASK_VERIFY, data: { jobId: job.id, tableIndex: endIdx } });
      return;
    }

    const allVerified = updatedTables.every((t) => t.verified);
    await writeMigrationJob(env.DB, {
      ...job,
      status: allVerified ? "completed" : "completed_with_warnings",
      phase: allVerified ? "completed" : "completed_with_warnings",
      tables: updatedTables,
      updatedAt: nowIso,
      finishedAt: nowIso,
    });
  } catch (err) {
    await handleTaskFailure(env.DB, job, TASK_VERIFY, err, isFinalAttempt);
  }
}
