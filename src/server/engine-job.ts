import type { RinEnv } from "@openrin/server";
import { resolveAllD1Bindings } from "@openrin/server/bindings";
import { AppError } from "@openrin/server/errors";
import { DB_MIGRATOR_JOB_KEY, type DbMigrationJobDTO } from "./types.ts";

const D1_QUOTA_ERROR_RE =
  /\bD1_ERROR\b.*(?:daily row (?:write|read) limit|exceeded.*(?:quota|limit)|storage limit|free tier)/i;
const D1_READONLY_ERROR_RE =
  /attempt to write a readonly database|SQLITE_READONLY|database is read-only|cannot write/i;
const MAX_ERROR_CAUSE_DEPTH = 5;

function extractErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (
    typeof err === "object" &&
    err !== null &&
    "message" in err &&
    typeof (err as { message: unknown }).message === "string"
  ) {
    return (err as { message: string }).message;
  }
  return String(err);
}

function matchesErrorChain(err: unknown, predicate: (msg: string) => boolean): boolean {
  const seen = new Set<unknown>();
  let current: unknown = err;
  for (let depth = 0; depth <= MAX_ERROR_CAUSE_DEPTH && current != null; depth += 1) {
    if (seen.has(current)) return false;
    seen.add(current);
    if (predicate(extractErrorMessage(current))) {
      return true;
    }
    if (typeof current === "object" && "cause" in current) {
      current = (current as { cause: unknown }).cause;
    } else {
      break;
    }
  }
  return false;
}

export function isD1ReadOnlyOrQuotaError(err: unknown): boolean {
  return matchesErrorChain(
    err,
    (msg) => D1_QUOTA_ERROR_RE.test(msg) || D1_READONLY_ERROR_RE.test(msg),
  );
}

export function isMissingTableError(err: unknown, tableName?: string): boolean {
  const re = tableName
    ? new RegExp(
        `no such table:\\s*["\`\\[]?${tableName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["\`\\]]?\\b`,
        "i",
      )
    : /no such table:/i;
  return matchesErrorChain(err, (msg) => re.test(msg));
}

export function resolveDbByName(env: RinEnv, name: string): D1Database | null {
  return resolveAllD1Bindings(env).find((b) => b.bindingName === name)?.binding ?? null;
}

export async function readMigrationJob(db: D1Database): Promise<DbMigrationJobDTO | null> {
  try {
    const row = await db
      .prepare("SELECT value_json FROM site_settings WHERE key = ? LIMIT 1")
      .bind(DB_MIGRATOR_JOB_KEY)
      .first<{ value_json?: string }>();
    if (!row?.value_json) return null;
    return JSON.parse(row.value_json) as DbMigrationJobDTO;
  } catch (err) {
    if (isMissingTableError(err, "site_settings")) {
      return null;
    }
    console.warn("[db-migrator] Failed to read migration job:", err);
    throw err;
  }
}

export async function readJobForTask(
  db: D1Database,
  taskName: string,
): Promise<DbMigrationJobDTO | null> {
  try {
    return await readMigrationJob(db);
  } catch (err) {
    if (isD1ReadOnlyOrQuotaError(err)) {
      console.warn(
        `[db-migrator] ${taskName} skipped due to D1 read-only/quota error while reading job; acking without retry:`,
        err,
      );
      return null;
    }
    throw err;
  }
}

export function prepareWriteMigrationJob(
  db: D1Database,
  job: DbMigrationJobDTO,
): D1PreparedStatement {
  return db
    .prepare(
      "INSERT OR REPLACE INTO site_settings (key, value_json, is_public, updated_at) VALUES (?, ?, 0, ?)",
    )
    .bind(DB_MIGRATOR_JOB_KEY, JSON.stringify(job), job.updatedAt);
}

export async function writeMigrationJob(db: D1Database, job: DbMigrationJobDTO): Promise<void> {
  await prepareWriteMigrationJob(db, job).run();
}

export async function clearMigrationJob(db: D1Database): Promise<void> {
  await db.prepare("DELETE FROM site_settings WHERE key = ?").bind(DB_MIGRATOR_JOB_KEY).run();
}

export async function assertDistinctPhysicalDatabases(
  sourceDb: D1Database,
  targetDb: D1Database,
): Promise<void> {
  if (sourceDb === targetDb) {
    throw new AppError("BAD_REQUEST", 400, "dbMigrator.samePhysicalDatabase");
  }

  const probeTableName = `__rin_migrator_probe_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  let created = false;
  try {
    await sourceDb.prepare(`CREATE TABLE "${probeTableName}" (id INTEGER PRIMARY KEY)`).run();
    created = true;
    const hit = await targetDb
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
      .bind(probeTableName)
      .first<{ name?: string }>();
    if (hit?.name === probeTableName) {
      throw new AppError("BAD_REQUEST", 400, "dbMigrator.samePhysicalDatabase");
    }
  } finally {
    if (created) {
      await sourceDb
        .prepare(`DROP TABLE IF EXISTS "${probeTableName}"`)
        .run()
        .catch((dropErr) => {
          console.warn("[db-migrator] Failed to drop alias probe table:", dropErr);
        });
    }
  }
}

export async function failJob(db: D1Database, job: DbMigrationJobDTO, err: unknown): Promise<void> {
  const nowIso = new Date().toISOString();
  await writeMigrationJob(db, {
    ...job,
    status: "failed",
    phase: "failed",
    error: err instanceof Error ? err.message : "Database migration failed",
    updatedAt: nowIso,
    finishedAt: nowIso,
  }).catch((writeErr) => {
    if (isD1ReadOnlyOrQuotaError(writeErr)) {
      console.warn(
        "[db-migrator] Skipping failed job state persistence due to D1 read-only/quota error:",
        writeErr,
      );
      return;
    }
    console.error("[db-migrator] Failed to persist failed job state:", writeErr);
  });
}

export async function handleTaskFailure(
  db: D1Database,
  job: DbMigrationJobDTO,
  taskName: string,
  err: unknown,
  isFinalAttempt: boolean,
): Promise<void> {
  if (isD1ReadOnlyOrQuotaError(err)) {
    console.warn(
      `[db-migrator] ${taskName} aborted due to D1 read-only/quota error; acking without retry:`,
      err,
    );
    await failJob(db, job, err);
    return;
  }
  if (isFinalAttempt) {
    await failJob(db, job, err);
    return;
  }
  throw err;
}

export function estimateRowBytes(row: Record<string, unknown>): number {
  let total = 32;
  for (const val of Object.values(row)) {
    if (typeof val === "string") total += val.length * 2;
    else if (val instanceof ArrayBuffer) total += val.byteLength;
    else if (ArrayBuffer.isView(val)) total += val.byteLength;
    else total += 16;
  }
  return total;
}
