import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Router } from "@openrin/contracts/router";
import type { RinEnv, ServerEnv } from "@openrin/server";
import { handleAppError } from "@openrin/server/errors";
import {
  assertDistinctPhysicalDatabases,
  handleCopyChunkTask,
  handlePrepareTask,
  readMigrationJob,
  writeMigrationJob,
} from "../server/engine.ts";
import { buildCopyStatements, buildSelectChunkQuery } from "../server/engine-copy.ts";
import { createDbMigratorRoutes } from "../server/routes.ts";
import {
  type DbMigrationJobDTO,
  type DbMigrationTablePlan,
  TASK_COPY_CHUNK,
} from "../server/types.ts";
import { createMockTaskQueue, createTestD1 } from "./test-helpers.ts";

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

describe("db-migrator safety regressions", () => {
  test("assertDistinctPhysicalDatabases handles source DB lacking site_settings and corrupted probe JSON without 500", async () => {
    const bareSource = new Database(":memory:");
    bareSource.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT);");
    const target = new Database(":memory:");
    createSiteSettingsTable(target);

    const bareSourceD1 = createTestD1(bareSource);
    const targetD1 = createTestD1(target);

    // Must not throw 500 when source lacks site_settings
    await expect(assertDistinctPhysicalDatabases(bareSourceD1, targetD1)).resolves.toBeUndefined();
    // Exact same binding reference must still fail
    await expect(assertDistinctPhysicalDatabases(bareSourceD1, bareSourceD1)).rejects.toThrow();

    // Target read errors must fail closed (never treated as distinct DB)
    const sharedSqlite = new Database(":memory:");
    const aliasSource = createTestD1(sharedSqlite);
    const aliasTarget = createTestD1(sharedSqlite);
    await expect(assertDistinctPhysicalDatabases(aliasSource, aliasTarget)).rejects.toThrow();

    const failingTarget = {
      prepare: () => ({
        bind: () => ({
          first: async () => {
            throw new Error("D1_ERROR: transient read failure");
          },
        }),
      }),
    } as unknown as D1Database;
    await expect(assertDistinctPhysicalDatabases(bareSourceD1, failingTarget)).rejects.toThrow(
      "transient read failure",
    );

    // Distinct DB with site_settings works without touching domain rows
    const sourceWithSettings = new Database(":memory:");
    createSiteSettingsTable(sourceWithSettings);
    target
      .prepare(
        "INSERT INTO site_settings (key, value_json, is_public, updated_at) VALUES (?, ?, 0, ?)",
      )
      .run("db_migrator.probe", "{invalid-json", "2026-01-01T00:00:00.000Z");
    await expect(
      assertDistinctPhysicalDatabases(createTestD1(sourceWithSettings), targetD1),
    ).resolves.toBeUndefined();

    // Full POST /start succeeds when source DB lacks site_settings (control DB env.DB holds job state)
    const control = new Database(":memory:");
    createSiteSettingsTable(control);
    const queue = createMockTaskQueue();
    const env = {
      DB: createTestD1(control),
      DB_SOURCE: bareSourceD1,
      DB_TARGET: createTestD1(new Database(":memory:")),
      TASK_QUEUE: queue.binding,
    } as unknown as RinEnv;

    const app = new Router<ServerEnv>();
    app.onError(handleAppError);
    app.use("*", async (c, next) => {
      c.set("rawDb", c.env.DB);
      c.set("user", { id: 1, username: "admin", role: "admin" } as never);
      return next();
    });
    app.route("/v1/admin/db-migrator", createDbMigratorRoutes());

    const res = await app.fetch(
      new Request("https://openrin.example/v1/admin/db-migrator/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sourceBinding: "DB_SOURCE", targetBinding: "DB_TARGET" }),
      }),
      env,
    );
    expect(res.status).toBe(202);
  });

  test("readMigrationJob preserves running status beyond 3 minutes so delayed Queue retries resume cleanly", async () => {
    const sqlite = new Database(":memory:");
    createSiteSettingsTable(sqlite);
    const d1 = createTestD1(sqlite);

    const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    const job: DbMigrationJobDTO = {
      id: "delayed-retry-job",
      sourceBinding: "DB",
      targetBinding: "DB_TARGET",
      overwriteTarget: false,
      status: "running",
      phase: "copying",
      totalTables: 1,
      totalRows: 10,
      copiedRows: 0,
      ddlStatements: [],
      dropStatements: [],
      tables: [
        {
          name: "items",
          columns: ["id"],
          pkColumns: ["id"],
          hasRowId: true,
          isVirtualFts: false,
          sourceRows: 10,
          copiedRows: 0,
          targetRows: null,
          verified: false,
        },
      ],
      error: null,
      startedAt: tenMinutesAgo,
      updatedAt: tenMinutesAgo,
      finishedAt: null,
    };

    await writeMigrationJob(d1, job);
    const readBack = await readMigrationJob(d1);
    expect(readBack).not.toBeNull();
    expect(readBack?.status).toBe("running");
    expect(readBack?.phase).toBe("copying");
    expect(readBack?.error).toBeNull();
  });

  test("handlePrepareTask supports backtick and bracket SQLite quoting for site_settings without matching backups", async () => {
    for (const quoted of ["`site_settings`", "[site_settings]"]) {
      const primarySqlite = new Database(":memory:");
      createSiteSettingsTable(primarySqlite);
      primarySqlite.exec("CREATE TABLE site_settings_backup (key TEXT PRIMARY KEY);");
      primarySqlite
        .prepare(
          "INSERT INTO site_settings (key, value_json, is_public, updated_at) VALUES (?, ?, 0, ?)",
        )
        .run("stale.key", JSON.stringify("old"), "2026-01-01T00:00:00.000Z");

      const primaryD1 = createTestD1(primarySqlite);
      const queue = createMockTaskQueue();
      const env = { DB: primaryD1, TASK_QUEUE: queue.binding } as unknown as RinEnv;

      const now = new Date().toISOString();
      const job: DbMigrationJobDTO = {
        id: `quoted-${quoted}`,
        sourceBinding: "DB_SOURCE",
        targetBinding: "DB",
        overwriteTarget: true,
        status: "running",
        phase: "preparing",
        totalTables: 1,
        totalRows: 0,
        copiedRows: 0,
        ddlStatements: [
          `CREATE TABLE IF NOT EXISTS ${quoted} (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, is_public INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL)`,
        ],
        dropStatements: [
          "DROP TABLE IF EXISTS `site_settings_backup`",
          `DROP TABLE IF EXISTS ${quoted};`,
        ],
        tables: [
          {
            name: "site_settings",
            columns: ["key", "value_json", "is_public", "updated_at"],
            pkColumns: ["key"],
            hasRowId: true,
            isVirtualFts: false,
            sourceRows: 0,
            copiedRows: 0,
            targetRows: null,
            verified: false,
          },
        ],
        error: null,
        startedAt: now,
        updatedAt: now,
        finishedAt: null,
      };

      await writeMigrationJob(primaryD1, job);
      await handlePrepareTask(env, { jobId: job.id, stepIndex: 0 }, true);

      const updatedJob = await readMigrationJob(primaryD1);
      expect(updatedJob?.status).toBe("running");
      expect(updatedJob?.phase).toBe("verifying");
      expect(
        primarySqlite.prepare("SELECT key FROM site_settings WHERE key = 'stale.key'").get(),
      ).toBeNull();
      expect(
        primarySqlite
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'site_settings_backup'",
          )
          .get(),
      ).toBeNull();
    }
  });

  test("copy statements prevent ON DELETE CASCADE on parent retry, support all-PK junctions, and stay idempotent without PK", async () => {
    const targetSqlite = new Database(":memory:");
    targetSqlite.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE parents (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
      CREATE TABLE children (
        id INTEGER PRIMARY KEY,
        parent_id INTEGER NOT NULL REFERENCES parents(id) ON DELETE CASCADE,
        label TEXT NOT NULL
      );
      CREATE TABLE junction (a INTEGER NOT NULL, b INTEGER NOT NULL, PRIMARY KEY (a, b));
      CREATE TABLE no_pk (x TEXT NOT NULL, y INTEGER NOT NULL);
      INSERT INTO parents (id, name) VALUES (1, 'Initial');
      INSERT INTO children (id, parent_id, label) VALUES (10, 1, 'Keep me');
    `);
    const targetD1 = createTestD1(targetSqlite);

    const parentPlan: DbMigrationTablePlan = {
      name: "parents",
      columns: ["id", "name"],
      pkColumns: ["id"],
      hasRowId: true,
      isVirtualFts: false,
      sourceRows: 1,
    };
    const parentStmts = buildCopyStatements(targetD1, parentPlan, [{ id: 1, name: "Retried" }], 99);
    await targetD1.batch(parentStmts);
    expect(
      (targetSqlite.prepare("SELECT COUNT(*) AS cnt FROM children").get() as { cnt: number }).cnt,
    ).toBe(1);
    expect(
      (targetSqlite.prepare("SELECT name FROM parents WHERE id = 1").get() as { name: string })
        .name,
    ).toBe("Retried");

    const junctionPlan: DbMigrationTablePlan = {
      name: "junction",
      columns: ["a", "b"],
      pkColumns: ["a", "b"],
      hasRowId: true,
      isVirtualFts: false,
      sourceRows: 1,
    };
    await targetD1.batch(buildCopyStatements(targetD1, junctionPlan, [{ a: 1, b: 2 }], 99));
    await targetD1.batch(buildCopyStatements(targetD1, junctionPlan, [{ a: 1, b: 2 }], 99));
    expect(
      (targetSqlite.prepare("SELECT COUNT(*) AS cnt FROM junction").get() as { cnt: number }).cnt,
    ).toBe(1);

    const noPkPlan: DbMigrationTablePlan = {
      name: "no_pk",
      columns: ["x", "y"],
      pkColumns: [],
      hasRowId: true,
      isVirtualFts: false,
      sourceRows: 1,
    };
    const noPkRows = [{ __rin_rowid: 7, x: "alpha", y: 42 }];
    await targetD1.batch(buildCopyStatements(targetD1, noPkPlan, noPkRows, 99));
    await targetD1.batch(buildCopyStatements(targetD1, noPkPlan, noPkRows, 99));
    expect(targetSqlite.prepare("SELECT rowid, x, y FROM no_pk").all()).toEqual([
      { rowid: 7, x: "alpha", y: 42 },
    ]);
  });

  test("nullable PK keyset cursor continues cleanly without skipping rows on leading or trailing NULLs", async () => {
    const plan: DbMigrationTablePlan = {
      name: "nullable_comp",
      columns: ["k1", "k2", "val"],
      pkColumns: ["k1", "k2"],
      hasRowId: false,
      isVirtualFts: false,
      sourceRows: 6,
    };

    const sourceSqlite = new Database(":memory:");
    sourceSqlite.exec("CREATE TABLE nullable_comp (k1 TEXT, k2 INTEGER, val TEXT);");
    const ins = sourceSqlite.prepare("INSERT INTO nullable_comp (k1, k2, val) VALUES (?, ?, ?)");
    ins.run(null, null, "r0");
    ins.run(null, 1, "r1");
    ins.run(null, 2, "r2");
    ins.run("a", null, "r3");
    ins.run("a", 1, "r4");
    ins.run("b", 1, "r5");

    // Leading NULL cursor [null, 1] must return (null, 2), (a, null), (a, 1), (b, 1)
    const leadingNullQuery = buildSelectChunkQuery(plan, false, 0, 2, [null, 1], 10);
    expect(leadingNullQuery.sql).not.toContain("OFFSET");
    const leadingRows = sourceSqlite
      .prepare(leadingNullQuery.sql)
      .all(...(leadingNullQuery.args as never[])) as Array<{ val: string }>;
    expect(leadingRows.map((r) => r.val)).toEqual(["r2", "r3", "r4", "r5"]);

    // Trailing NULL cursor ["a", null] must fall back to OFFSET and return (a, 1), (b, 1)
    const trailingNullQuery = buildSelectChunkQuery(plan, false, 0, 4, ["a", null], 10);
    expect(trailingNullQuery.sql).toContain("OFFSET");
    const trailingRows = sourceSqlite
      .prepare(trailingNullQuery.sql)
      .all(...(trailingNullQuery.args as never[])) as Array<{ val: string }>;
    expect(trailingRows.map((r) => r.val)).toEqual(["r4", "r5"]);

    // End-to-end handleCopyChunkTask preserves nullable PK rows without duplicates on retry
    const controlSqlite = new Database(":memory:");
    createSiteSettingsTable(controlSqlite);
    const targetSqlite = new Database(":memory:");
    targetSqlite.exec(
      "CREATE TABLE nullable_comp (k1 TEXT, k2 INTEGER, val TEXT, PRIMARY KEY (k1, k2));",
    );
    const queue = createMockTaskQueue();
    const controlD1 = createTestD1(controlSqlite);
    const env = {
      DB: controlD1,
      DB_SOURCE: createTestD1(sourceSqlite),
      DB_TARGET: createTestD1(targetSqlite),
      TASK_QUEUE: queue.binding,
    } as unknown as RinEnv;
    const now = new Date().toISOString();
    await writeMigrationJob(controlD1, {
      id: "null-pk-job",
      sourceBinding: "DB_SOURCE",
      targetBinding: "DB_TARGET",
      overwriteTarget: false,
      status: "running",
      phase: "copying",
      totalTables: 1,
      totalRows: 6,
      copiedRows: 0,
      ddlStatements: [],
      dropStatements: [],
      tables: [{ ...plan, hasRowId: true, copiedRows: 0, targetRows: null, verified: false }],
      error: null,
      startedAt: now,
      updatedAt: now,
      finishedAt: null,
    });
    await handleCopyChunkTask(env, { jobId: "null-pk-job", tableIndex: 0, lastRowId: 0 }, true);
    // Replay the exact same chunk to assert idempotency with NULL PKs
    await handleCopyChunkTask(env, { jobId: "null-pk-job", tableIndex: 0, lastRowId: 0 }, true);
    expect(
      (targetSqlite.prepare("SELECT COUNT(*) AS cnt FROM nullable_comp").get() as { cnt: number })
        .cnt,
    ).toBe(6);
    expect(queue.messages.some((m) => (m.body as { type: string }).type !== TASK_COPY_CHUNK)).toBe(
      true,
    );
  });

  test("UI adheres to first-screen rule (cutover in top-toolbar dialog) and table toggle exposes aria-expanded", () => {
    const pageSrc = readFileSync(resolve(import.meta.dir, "../admin/DbMigratorPage.vue"), "utf8");
    const listSrc = readFileSync(
      resolve(import.meta.dir, "../admin/DbMigratorTableList.vue"),
      "utf8",
    );

    expect(pageSrc).toContain("RinDialog");
    expect(pageSrc).toContain('aria-haspopup="dialog"');
    const progressIdx = pageSrc.indexOf("<DbMigratorProgressCard");
    const cutoverIdx = pageSrc.indexOf("t('plugin.dbMigrator.cutoverDesc')");
    const dialogIdx = pageSrc.indexOf("<RinDialog");
    expect(progressIdx).toBeGreaterThan(-1);
    expect(dialogIdx).toBeGreaterThan(progressIdx);
    expect(cutoverIdx).toBeGreaterThan(dialogIdx);

    expect(listSrc).toContain(':aria-expanded="expanded"');
    expect(listSrc).toContain(':aria-controls="expanded ? panelId : undefined"');
    expect(listSrc).not.toMatch(/border-left|border-inline-start/i);
    expect(pageSrc).not.toMatch(/border-left|border-inline-start/i);
  });

  test("assertDistinctPhysicalDatabases detects aliased DBs via temp table probe when site_settings is absent", async () => {
    const sharedSqlite = new Database(":memory:");
    sharedSqlite.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT);");
    const aliasA = createTestD1(sharedSqlite);
    const aliasB = createTestD1(sharedSqlite);

    await expect(assertDistinctPhysicalDatabases(aliasA, aliasB)).rejects.toThrow();
    const leftover = sharedSqlite
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '__rin_migrator_probe_%'",
      )
      .all();
    expect(leftover).toEqual([]);
  });
});
