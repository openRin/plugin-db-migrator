import type { RinEnv } from "@openrin/server";
import { AppError } from "@openrin/server/errors";
import { enqueueTask } from "@openrin/server/task-queue";
import {
  assertDistinctPhysicalDatabases,
  clearMigrationJob,
  estimateRowBytes,
  failJob,
  readMigrationJob,
  resolveDbByName,
  writeMigrationJob,
} from "./engine-job.ts";
import { handlePrepareTask } from "./engine-prepare.ts";
import { countTableRows, prepareCountTableRows, quoteIdent } from "./schema.ts";
import {
  DB_MIGRATOR_JOB_KEY,
  DB_MIGRATOR_PROBE_KEY,
  TASK_COPY_CHUNK,
  TASK_VERIFY,
} from "./types.ts";

export {
  assertDistinctPhysicalDatabases,
  clearMigrationJob,
  handlePrepareTask,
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
  const job = await readMigrationJob(env.DB);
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
      await writeMigrationJob(env.DB, { ...job, phase: "verifying", updatedAt: nowIso });
      await enqueueTask(env, { type: TASK_VERIFY, data: { jobId: job.id, tableIndex: 0 } });
      return;
    }

    const table = job.tables[tableIndex]!;
    const lastRowId = Math.max(0, Number(data.lastRowId ?? 0));
    const offset = Math.max(0, Number(data.offset ?? 0));
    const pkCols = table.pkColumns ?? [];
    const useKeysetPk = !table.hasRowId && pkCols.length > 0;
    const lastPkValues =
      useKeysetPk && Array.isArray(data.lastPkValues) && data.lastPkValues.length === pkCols.length
        ? data.lastPkValues
        : null;
    const quotedTbl = quoteIdent(table.name);
    const colList = table.columns.map(quoteIdent).join(", ");
    const isSiteSettings = table.name === "site_settings";

    let rows: Array<Record<string, unknown>> = [];
    if (table.hasRowId) {
      const sql = isSiteSettings
        ? `SELECT rowid AS __rin_rowid, ${colList} FROM ${quotedTbl} WHERE key NOT IN (?, ?) AND rowid > ? ORDER BY rowid ASC LIMIT ?`
        : `SELECT rowid AS __rin_rowid, ${colList} FROM ${quotedTbl} WHERE rowid > ? ORDER BY rowid ASC LIMIT ?`;
      const args = isSiteSettings
        ? [DB_MIGRATOR_JOB_KEY, DB_MIGRATOR_PROBE_KEY, lastRowId, COPY_ROW_LIMIT]
        : [lastRowId, COPY_ROW_LIMIT];
      const res = await sourceDb.prepare(sql).bind(...args).all<Record<string, unknown>>();
      rows = res.results ?? [];
    } else if (useKeysetPk) {
      const whereParts: string[] = [];
      const args: unknown[] = [];
      if (isSiteSettings) {
        whereParts.push("key NOT IN (?, ?)");
        args.push(DB_MIGRATOR_JOB_KEY, DB_MIGRATOR_PROBE_KEY);
      }
      if (lastPkValues) {
        const quotedPk = pkCols.map(quoteIdent);
        if (quotedPk.length === 1) {
          whereParts.push(`${quotedPk[0]!} > ?`);
          args.push(lastPkValues[0]);
        } else {
          const pkPlaceholders = quotedPk.map(() => "?").join(", ");
          whereParts.push(`(${quotedPk.join(", ")}) > (${pkPlaceholders})`);
          args.push(...lastPkValues);
        }
      }
      const whereClause = whereParts.length > 0 ? `WHERE ${whereParts.join(" AND ")} ` : "";
      const orderCols = pkCols.map((c) => `${quoteIdent(c)} ASC`).join(", ");
      const sql = `SELECT ${colList} FROM ${quotedTbl} ${whereClause}ORDER BY ${orderCols} LIMIT ?`;
      args.push(COPY_ROW_LIMIT);
      const res = await sourceDb.prepare(sql).bind(...args).all<Record<string, unknown>>();
      rows = res.results ?? [];
    } else {
      const orderCols = table.columns[0] ? `ORDER BY ${quoteIdent(table.columns[0])} ASC` : "";
      const sql = isSiteSettings
        ? `SELECT ${colList} FROM ${quotedTbl} WHERE key NOT IN (?, ?) ${orderCols} LIMIT ? OFFSET ?`
        : `SELECT ${colList} FROM ${quotedTbl} ${orderCols} LIMIT ? OFFSET ?`;
      const args = isSiteSettings
        ? [DB_MIGRATOR_JOB_KEY, DB_MIGRATOR_PROBE_KEY, COPY_ROW_LIMIT, offset]
        : [COPY_ROW_LIMIT, offset];
      const res = await sourceDb.prepare(sql).bind(...args).all<Record<string, unknown>>();
      rows = res.results ?? [];
    }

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
      const stmts: D1PreparedStatement[] = [];
      const placeholders = table.columns.map(() => "?").join(", ");
      if (table.isVirtualFts) {
        for (const row of selectedRows) {
          const rid = Number(row.__rin_rowid);
          const vals = table.columns.map((c) => row[c] ?? null);
          stmts.push(targetDb.prepare(`DELETE FROM ${quotedTbl} WHERE rowid = ?`).bind(rid));
          stmts.push(
            targetDb
              .prepare(`INSERT INTO ${quotedTbl} (rowid, ${colList}) VALUES (?, ${placeholders})`)
              .bind(rid, ...vals),
          );
        }
      } else {
        const rowsPerStmt = Math.max(1, Math.floor(D1_MAX_BIND_PARAMS / Math.max(1, table.columns.length)));
        const rowPlaceholder = `(${placeholders})`;
        for (let i = 0; i < selectedRows.length; i += rowsPerStmt) {
          const chunk = selectedRows.slice(i, i + rowsPerStmt);
          const valuesClause =
            chunk.length === 1
              ? rowPlaceholder
              : Array.from({ length: chunk.length }, () => rowPlaceholder).join(", ");
          const bindValues: unknown[] = [];
          for (const row of chunk) {
            for (const c of table.columns) bindValues.push(row[c] ?? null);
          }
          stmts.push(
            targetDb
              .prepare(`INSERT OR REPLACE INTO ${quotedTbl} (${colList}) VALUES ${valuesClause}`)
              .bind(...bindValues),
          );
        }
      }
      await targetDb.batch(stmts);
    }

    const updatedTables = job.tables.map((t, idx) =>
      idx === tableIndex ? { ...t, copiedRows: t.copiedRows + selectedRows.length } : t,
    );
    const copiedRows = updatedTables.reduce((sum, t) => sum + t.copiedRows, 0);
    const hitEndOfTable = rows.length < COPY_ROW_LIMIT && selectedRows.length === rows.length;

    if (!hitEndOfTable && selectedRows.length > 0) {
      const lastRow = selectedRows[selectedRows.length - 1]!;
      const nextLastRowId = table.hasRowId ? Number(lastRow.__rin_rowid ?? lastRowId) : 0;
      const nextOffset = table.hasRowId || useKeysetPk ? 0 : offset + selectedRows.length;
      const nextLastPkValues = useKeysetPk ? pkCols.map((c) => lastRow[c] ?? null) : null;
      await writeMigrationJob(env.DB, { ...job, tables: updatedTables, copiedRows, updatedAt: nowIso });
      await enqueueTask(env, {
        type: TASK_COPY_CHUNK,
        data: { jobId: job.id, tableIndex, lastRowId: nextLastRowId, offset: nextOffset, lastPkValues: nextLastPkValues },
      });
      return;
    }

    let nextIdx = tableIndex + 1;
    while (nextIdx < updatedTables.length && updatedTables[nextIdx]!.sourceRows === 0) nextIdx += 1;
    if (nextIdx < updatedTables.length) {
      await writeMigrationJob(env.DB, { ...job, tables: updatedTables, copiedRows, updatedAt: nowIso });
      await enqueueTask(env, {
        type: TASK_COPY_CHUNK,
        data: { jobId: job.id, tableIndex: nextIdx, lastRowId: 0, offset: 0, lastPkValues: null },
      });
      return;
    }

    await writeMigrationJob(env.DB, { ...job, phase: "verifying", tables: updatedTables, copiedRows, updatedAt: nowIso });
    await enqueueTask(env, { type: TASK_VERIFY, data: { jobId: job.id, tableIndex: 0 } });
  } catch (err) {
    if (isFinalAttempt) {
      await failJob(env.DB, job, err);
      return;
    }
    throw err;
  }
}

export async function handleVerifyTask(
  env: RinEnv,
  data: Record<string, unknown>,
  isFinalAttempt: boolean,
): Promise<void> {
  const job = await readMigrationJob(env.DB);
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
        targetDb.batch<{ cnt?: number }>(tgtCountStmts).catch(() => null),
      ]);
      const tgtCounts = tgtResults
        ? tgtResults.map((res) => Number(res.results?.[0]?.cnt ?? 0))
        : await Promise.all(slice.map((tbl) => countTableRows(targetDb, tbl.name).catch(() => -1)));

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
    if (isFinalAttempt) {
      await failJob(env.DB, job, err);
      return;
    }
    throw err;
  }
}
