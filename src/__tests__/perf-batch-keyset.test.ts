import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { Router } from "@openrin/contracts/router";
import type { RinEnv, ServerEnv } from "@openrin/server";
import { handleAppError } from "@openrin/server/errors";
import { handleQueue } from "@openrin/server/runtime";
import { handleVerifyTask, readMigrationJob, writeMigrationJob } from "../server/engine.ts";
import { createDbMigratorRoutes } from "../server/routes.ts";
import { introspectDatabase, introspectDropStatements } from "../server/schema.ts";
import { type DbMigrationJobDTO, TASK_COPY_CHUNK } from "../server/types.ts";
import { createMockTaskQueue, MIGRATOR_PLUGINS } from "./test-helpers.ts";

interface RecordedSql {
  sql: string;
  args: unknown[];
  viaBatch: boolean;
}

function createSpyD1(sqlite: Database): {
  db: D1Database;
  queries: RecordedSql[];
  batchSizes: number[];
} {
  const queries: RecordedSql[] = [];
  const batchSizes: number[] = [];

  const makePrepared = (sql: string, args: unknown[] = []) => {
    const isQuery = /^\s*(SELECT|PRAGMA|WITH)\b/i.test(sql);
    return {
      bind(...nextArgs: unknown[]) {
        return makePrepared(sql, nextArgs);
      },
      async first<T = Record<string, unknown>>() {
        queries.push({ sql, args, viaBatch: false });
        return (sqlite.prepare(sql).get(...(args as never[])) as T | undefined) ?? null;
      },
      async all<T = Record<string, unknown>>() {
        queries.push({ sql, args, viaBatch: false });
        return {
          results: sqlite.prepare(sql).all(...(args as never[])) as T[],
          success: true,
          meta: {},
        };
      },
      async run() {
        queries.push({ sql, args, viaBatch: false });
        sqlite.prepare(sql).run(...(args as never[]));
        return { results: [], success: true, meta: {} };
      },
      _execBatch() {
        queries.push({ sql, args, viaBatch: true });
        if (isQuery) {
          return {
            results: sqlite.prepare(sql).all(...(args as never[])),
            success: true,
            meta: {},
          };
        }
        sqlite.prepare(sql).run(...(args as never[]));
        return { results: [], success: true, meta: {} };
      },
    };
  };

  const db = {
    prepare(sql: string) {
      return makePrepared(sql);
    },
    async batch(stmts: Array<{ _execBatch: () => unknown }>) {
      batchSizes.push(stmts.length);
      return stmts.map((s) => s._execBatch());
    },
  } as unknown as D1Database;

  return { db, queries, batchSizes };
}

function createSiteSettingsTable(sqlite: Database): void {
  sqlite.exec(`
    CREATE TABLE site_settings (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      is_public INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );
  `);
}

function createAppHarness(sourceDb: D1Database, targetDb: D1Database) {
  const queue = createMockTaskQueue();
  const env = { DB: sourceDb, DB_TARGET: targetDb, TASK_QUEUE: queue.binding } as unknown as RinEnv;
  const app = new Router<ServerEnv>();
  app.onError(handleAppError);
  app.use("*", async (c, next) => {
    c.set("rawDb", c.env.DB);
    c.set("user", { id: 1, username: "admin", role: "admin" } as never);
    return next();
  });
  app.route("/v1/admin/db-migrator", createDbMigratorRoutes());

  const req = (path: string, init?: RequestInit) =>
    app.fetch(new Request(`https://openrin.example${path}`, init), env);
  return { env, queue, req };
}

async function drainQueue(env: RinEnv, queue: ReturnType<typeof createMockTaskQueue>) {
  while (queue.messages.length > 0) {
    const batch = queue.messages.splice(0, 1);
    await handleQueue(
      { messages: batch } as unknown as MessageBatch<unknown>,
      env,
      {} as ExecutionContext,
      MIGRATOR_PLUGINS,
    );
  }
}

describe("SQL batching, drop introspection, and composite-PK keyset copy", () => {
  test("introspectDatabase combines FK, table_info, and COUNT(*) into a single batch and extracts ordered pkColumns", async () => {
    const sqlite = new Database(":memory:");
    sqlite.exec(`
      CREATE TABLE parents (id INTEGER PRIMARY KEY);
      CREATE TABLE children (
        id INTEGER PRIMARY KEY,
        parent_id INTEGER REFERENCES parents(id)
      );
      CREATE TABLE composite_kv (
        payload TEXT NOT NULL,
        seq INTEGER NOT NULL,
        tenant TEXT NOT NULL,
        PRIMARY KEY (tenant, seq)
      ) WITHOUT ROWID;
    `);
    const spy = createSpyD1(sqlite);
    const schema = await introspectDatabase(spy.db);

    expect(spy.batchSizes).toHaveLength(1);
    expect(spy.batchSizes[0]).toBe(9); // 3 FK + 3 table_info + 3 COUNT(*)
    const composite = schema.tables.find((t) => t.name === "composite_kv");
    expect(composite?.hasRowId).toBe(false);
    expect(composite?.pkColumns).toEqual(["tenant", "seq"]);

    const names = schema.tables.map((t) => t.name);
    expect(names.indexOf("parents")).toBeLessThan(names.indexOf("children"));
  });

  test("POST /start skips summarizeBinding(target) when overwriteTarget=true and uses lightweight introspectDropStatements", async () => {
    const sourceSqlite = new Database(":memory:");
    createSiteSettingsTable(sourceSqlite);
    sourceSqlite.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, title TEXT NOT NULL);");

    const targetSqlite = new Database(":memory:");
    targetSqlite.exec(`
      CREATE TABLE old_parent (id INTEGER PRIMARY KEY);
      CREATE TABLE old_child (id INTEGER PRIMARY KEY, pid INTEGER REFERENCES old_parent(id));
      INSERT INTO old_parent (id) VALUES (1);
      INSERT INTO old_child (id, pid) VALUES (10, 1);
    `);

    const sourceSpy = createSpyD1(sourceSqlite);
    const targetSpy = createSpyD1(targetSqlite);

    // Direct check of introspectDropStatements
    const drops = await introspectDropStatements(targetSpy.db);
    expect(drops).toEqual([
      'DROP TABLE IF EXISTS "old_child"',
      'DROP TABLE IF EXISTS "old_parent"',
    ]);
    expect(targetSpy.queries.some((q) => /COUNT\(\*\)/i.test(q.sql))).toBe(false);
    expect(targetSpy.queries.some((q) => /PRAGMA\s+table_info/i.test(q.sql))).toBe(false);

    targetSpy.queries.length = 0;
    const { req } = createAppHarness(sourceSpy.db, targetSpy.db);
    const res = await req("/v1/admin/db-migrator/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sourceBinding: "DB",
        targetBinding: "DB_TARGET",
        overwriteTarget: true,
      }),
    });
    expect(res.status).toBe(202);
    expect(targetSpy.queries.some((q) => /COUNT\(\*\)/i.test(q.sql))).toBe(false);
    expect(targetSpy.queries.some((q) => /PRAGMA\s+table_info/i.test(q.sql))).toBe(false);
    expect(targetSpy.queries.some((q) => /PRAGMA\s+foreign_key_list/i.test(q.sql))).toBe(true);
  });

  test("handleVerifyTask batches COUNT(*) per DB and falls back per-table on target batch error", async () => {
    const sourceSqlite = new Database(":memory:");
    const targetSqlite = new Database(":memory:");
    createSiteSettingsTable(sourceSqlite);
    createSiteSettingsTable(targetSqlite);
    sourceSqlite.exec(
      "CREATE TABLE t1 (id INTEGER PRIMARY KEY); CREATE TABLE t2 (id INTEGER PRIMARY KEY);",
    );
    targetSqlite.exec("CREATE TABLE t1 (id INTEGER PRIMARY KEY);");
    sourceSqlite.exec("INSERT INTO t1 VALUES (1), (2); INSERT INTO t2 VALUES (1);");
    targetSqlite.exec("INSERT INTO t1 VALUES (1), (2);");

    const sourceSpy = createSpyD1(sourceSqlite);
    const targetSpy = createSpyD1(targetSqlite);
    const env = { DB: sourceSpy.db, DB_TARGET: targetSpy.db } as unknown as RinEnv;

    const now = new Date().toISOString();
    const job: DbMigrationJobDTO = {
      id: "verify-batch-test",
      sourceBinding: "DB",
      targetBinding: "DB_TARGET",
      overwriteTarget: false,
      status: "running",
      phase: "verifying",
      totalTables: 2,
      totalRows: 3,
      copiedRows: 3,
      ddlStatements: [],
      dropStatements: [],
      tables: [
        {
          name: "t1",
          columns: ["id"],
          hasRowId: true,
          isVirtualFts: false,
          sourceRows: 2,
          copiedRows: 2,
          targetRows: null,
          verified: false,
        },
        {
          name: "t2",
          columns: ["id"],
          hasRowId: true,
          isVirtualFts: false,
          sourceRows: 1,
          copiedRows: 1,
          targetRows: null,
          verified: false,
        },
      ],
      error: null,
      startedAt: now,
      updatedAt: now,
      finishedAt: null,
    };

    // Case A: target missing t2 -> batch throws, per-table fallback marks t1 verified and t2 -1
    await writeMigrationJob(sourceSpy.db, job);
    sourceSpy.batchSizes.length = 0;
    targetSpy.batchSizes.length = 0;
    await handleVerifyTask(env, { jobId: job.id, tableIndex: 0 }, true);

    expect(sourceSpy.batchSizes).toEqual([2]);
    expect(targetSpy.batchSizes).toEqual([2]);
    const afterFallback = await readMigrationJob(sourceSpy.db);
    expect(afterFallback?.status).toBe("completed_with_warnings");
    expect(afterFallback?.tables[0]).toMatchObject({
      sourceRows: 2,
      targetRows: 2,
      verified: true,
    });
    expect(afterFallback?.tables[1]).toMatchObject({
      sourceRows: 1,
      targetRows: -1,
      verified: false,
    });

    // Case B: both DBs healthy -> single batch per DB, zero per-table COUNT(*) calls
    targetSqlite.exec("CREATE TABLE t2 (id INTEGER PRIMARY KEY); INSERT INTO t2 VALUES (1);");
    await writeMigrationJob(sourceSpy.db, job);
    sourceSpy.queries.length = 0;
    targetSpy.queries.length = 0;
    sourceSpy.batchSizes.length = 0;
    targetSpy.batchSizes.length = 0;
    await handleVerifyTask(env, { jobId: job.id, tableIndex: 0 }, true);

    expect(sourceSpy.batchSizes).toEqual([2]);
    expect(targetSpy.batchSizes).toEqual([2]);
    expect(sourceSpy.queries.filter((q) => /COUNT\(\*\)/i.test(q.sql) && !q.viaBatch)).toHaveLength(
      0,
    );
    expect(targetSpy.queries.filter((q) => /COUNT\(\*\)/i.test(q.sql) && !q.viaBatch)).toHaveLength(
      0,
    );
    const afterOk = await readMigrationJob(sourceSpy.db);
    expect(afterOk?.status).toBe("completed");
    expect(afterOk?.tables.every((t) => t.verified)).toBe(true);
  });

  test("composite-PK WITHOUT ROWID keyset copy migrates straddling keys with zero OFFSET, packs INSERTs <=99 binds, and clears DDL at copying phase", async () => {
    const sourceSqlite = new Database(":memory:");
    const targetSqlite = new Database(":memory:");
    createSiteSettingsTable(sourceSqlite);
    sourceSqlite.exec(`
      CREATE TABLE kv_comp (
        val TEXT NOT NULL,
        seq INTEGER NOT NULL,
        tenant TEXT NOT NULL,
        note TEXT NOT NULL,
        PRIMARY KEY (tenant, seq)
      ) WITHOUT ROWID;
    `);
    const ins = sourceSqlite.prepare(
      "INSERT INTO kv_comp (tenant, seq, val, note) VALUES (?, ?, ?, ?)",
    );
    // 250 rows across tenants where tenant "b" straddles both 100-row chunk boundaries
    const expectedKeys = new Set<string>();
    for (let i = 0; i < 250; i += 1) {
      const tenant = i < 60 ? "a" : i < 220 ? "b" : "c";
      ins.run(tenant, i, `v-${i}`, `n-${i}`);
      expectedKeys.add(`${tenant}:${i}`);
    }

    const sourceSpy = createSpyD1(sourceSqlite);
    const targetSpy = createSpyD1(targetSqlite);
    const { env, queue, req } = createAppHarness(sourceSpy.db, targetSpy.db);

    const startRes = await req("/v1/admin/db-migrator/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceBinding: "DB", targetBinding: "DB_TARGET" }),
    });
    expect(startRes.status).toBe(202);

    // Run prepare step and verify ddlStatements/dropStatements cleared on transition to copying
    const firstMsg = queue.messages.splice(0, 1);
    await handleQueue(
      { messages: firstMsg } as unknown as MessageBatch<unknown>,
      env,
      {} as ExecutionContext,
      MIGRATOR_PLUGINS,
    );
    const copyingJob = await readMigrationJob(sourceSpy.db);
    expect(copyingJob?.phase).toBe("copying");
    expect(copyingJob?.ddlStatements).toEqual([]);
    expect(copyingJob?.dropStatements).toEqual([]);
    expect((queue.messages[0]!.body as { type: string }).type).toBe(TASK_COPY_CHUNK);

    await drainQueue(env, queue);

    // Zero OFFSET queries on source for composite WITHOUT ROWID table
    const compSelects = sourceSpy.queries.filter((q) => /FROM "kv_comp"/i.test(q.sql));
    expect(compSelects.length).toBeGreaterThanOrEqual(3);
    expect(compSelects.some((q) => /\bOFFSET\b/i.test(q.sql))).toBe(false);
    expect(compSelects.some((q) => /\("tenant", "seq"\) > \(\?, \?\)/.test(q.sql))).toBe(true);

    // All upsert statements respect D1 <=99 bind limit and pack multiple rows without cascade-deleting INSERT OR REPLACE
    const kvInserts = targetSpy.queries.filter((q) =>
      /INSERT INTO "kv_comp".*ON CONFLICT/i.test(q.sql),
    );
    expect(kvInserts.length).toBeLessThan(20); // 250 rows / 24 rows-per-stmt across 3 chunks = 12 stmts
    for (const stmt of kvInserts) {
      expect(stmt.args.length).toBeLessThanOrEqual(99);
    }

    const copiedRows = targetSqlite
      .prepare("SELECT tenant, seq, val, note FROM kv_comp ORDER BY tenant, seq")
      .all() as Array<{ tenant: string; seq: number; val: string; note: string }>;
    expect(copiedRows).toHaveLength(250);
    const actualKeys = new Set(copiedRows.map((r) => `${r.tenant}:${r.seq}`));
    expect(actualKeys).toEqual(expectedKeys);

    const finalJob = await readMigrationJob(sourceSpy.db);
    expect(finalJob?.status).toBe("completed");
    expect(finalJob?.ddlStatements).toEqual([]);
    expect(finalJob?.dropStatements).toEqual([]);
    expect(finalJob?.tables.every((t) => t.verified)).toBe(true);
  });
});
