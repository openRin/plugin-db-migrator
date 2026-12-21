import type { RinEnv } from "@openrin/server";
import { resolveAllD1Bindings } from "@openrin/server/bindings";
import { AppError } from "@openrin/server/errors";
import { DB_MIGRATOR_JOB_KEY, DB_MIGRATOR_PROBE_KEY, type DbMigrationJobDTO } from "./types.ts";

function isMissingTableError(err: unknown): boolean {
  return err instanceof Error && /no such table/i.test(err.message);
}

function safeParseJsonString(raw: string): string | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "string" ? parsed : null;
  } catch {
    return null;
  }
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
  } catch {
    return null;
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

  const token = crypto.randomUUID();
  const nowIso = new Date().toISOString();
  let inserted = false;
  let probeTableName = "";

  try {
    await sourceDb
      .prepare(
        "INSERT OR REPLACE INTO site_settings (key, value_json, is_public, updated_at) VALUES (?, ?, 0, ?)",
      )
      .bind(DB_MIGRATOR_PROBE_KEY, JSON.stringify(token), nowIso)
      .run();
    inserted = true;
  } catch (err) {
    if (isMissingTableError(err)) {
      probeTableName = `__rin_migrator_probe_${token.replace(/-/g, "").slice(0, 16)}`;
      try {
        await sourceDb.prepare(`CREATE TABLE "${probeTableName}" (id INTEGER PRIMARY KEY)`).run();
        const hit = await targetDb
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
          .bind(probeTableName)
          .first<{ name?: string }>();
        if (hit?.name === probeTableName) {
          throw new AppError("BAD_REQUEST", 400, "dbMigrator.samePhysicalDatabase");
        }
      } finally {
        await sourceDb
          .prepare(`DROP TABLE IF EXISTS "${probeTableName}"`)
          .run()
          .catch((dropErr) => {
            console.warn("[db-migrator] Failed to drop alias probe table:", dropErr);
          });
      }
      return;
    }
    throw err;
  }

  try {
    const targetHit = await targetDb
      .prepare("SELECT value_json FROM site_settings WHERE key = ? LIMIT 1")
      .bind(DB_MIGRATOR_PROBE_KEY)
      .first<{ value_json?: string }>()
      .catch(() => null);
    if (targetHit?.value_json && safeParseJsonString(targetHit.value_json) === token) {
      throw new AppError("BAD_REQUEST", 400, "dbMigrator.samePhysicalDatabase");
    }
  } finally {
    if (inserted) {
      await sourceDb
        .prepare("DELETE FROM site_settings WHERE key = ?")
        .bind(DB_MIGRATOR_PROBE_KEY)
        .run()
        .catch((delErr) => {
          console.warn("[db-migrator] Failed to clean up alias probe row:", delErr);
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
    console.error("[db-migrator] Failed to persist failed job state:", writeErr);
  });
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
