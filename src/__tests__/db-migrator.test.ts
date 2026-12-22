import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { RinPluginManifestSchema, type SupportedLocale, v } from "@openrin/contracts";
import { Router } from "@openrin/contracts/router";
import { isServerErrorKey, translateServerError } from "@openrin/i18n/errors";
import type { RinEnv, ServerEnv } from "@openrin/server";
import { handleAppError } from "@openrin/server/errors";
import { handleQueue } from "@openrin/server/runtime";
import { handlePrepareTask, readMigrationJob, writeMigrationJob } from "../server/engine.ts";
import {
  DB_MIGRATOR_SERVER_ERRORS,
  type DbMigratorServerErrorKey,
  registerDbMigratorServerErrors,
} from "../server/errors.ts";
import { createDbMigratorRoutes } from "../server/routes.ts";
import {
  DB_MIGRATOR_JOB_KEY,
  type DbMigrationJobDTO,
  type DbMigratorStatusResponse,
  TASK_PREPARE,
} from "../server/types.ts";
import {
  createGenericSourceDb,
  createHarness,
  createMockTaskQueue,
  createTestD1,
  MIGRATOR_PLUGINS,
} from "./test-helpers.ts";

describe("@openrin/plugin-db-migrator", () => {
  test("rin.plugin.json conforms to RinPluginManifestSchema with queue capability", () => {
    const raw = readFileSync(resolve(import.meta.dir, "../../rin.plugin.json"), "utf8");
    const manifest = v.parse(RinPluginManifestSchema, JSON.parse(raw));
    expect(manifest.id).toBe("db-migrator");
    expect(manifest.author).toBe("openRin");
    expect(manifest.defaultEnabled).toBe(true);
    expect(manifest.serverCapabilities?.routes).toEqual(["/v1/admin/db-migrator"]);
    expect(manifest.serverCapabilities?.services).toEqual(["queue"]);
  });

  test("registers and localizes all 7 server error keys across 4 locales", async () => {
    registerDbMigratorServerErrors();
    const locales: SupportedLocale[] = ["en", "zh-CN", "zh-TW", "ja"];
    const keys = Object.keys(DB_MIGRATOR_SERVER_ERRORS.en) as DbMigratorServerErrorKey[];
    expect(keys).toHaveLength(7);

    for (const key of keys) {
      expect(isServerErrorKey(key)).toBe(true);
      for (const locale of locales) {
        const msg = translateServerError(locale, key, { name: "DB_MISSING" });
        expect(msg.length).toBeGreaterThan(0);
        if (key === "dbMigrator.bindingNotFound") {
          expect(msg).toContain("DB_MISSING");
        }
      }
    }

    const { req } = createHarness({ withTarget: true });
    const jaRes = await req("/v1/admin/db-migrator/start", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Rin-Locale": "ja" },
      body: JSON.stringify({ sourceBinding: "DB", targetBinding: "DB_GHOST" }),
    });
    expect(jaRes.status).toBe(400);
    const jaBody = (await jaRes.json()) as { error: { messageKey: string; message: string } };
    expect(jaBody.error.messageKey).toBe("dbMigrator.bindingNotFound");
    expect(jaBody.error.message).toContain("DB_GHOST");
    expect(jaBody.error.message).toContain("見つかりません");
  });

  test("GET /status and preflight checks reject single DB, same binding, and same physical DB", async () => {
    const single = createHarness({ withTarget: false });
    const fullStatus = (await (
      await single.req("/v1/admin/db-migrator/status")
    ).json()) as DbMigratorStatusResponse;
    expect(fullStatus.bindings).toHaveLength(1);
    expect(fullStatus.bindings[0]?.tableCount).toBe(5);
    expect(fullStatus.queueBound).toBe(true);

    const lightStatus = (await (
      await single.req("/v1/admin/db-migrator/status?light=1")
    ).json()) as DbMigratorStatusResponse;
    expect(lightStatus.bindings[0]?.tableCount).toBe(-1);
    expect(lightStatus.bindings[0]?.totalRows).toBe(-1);

    const needTwo = await single.req("/v1/admin/db-migrator/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceBinding: "DB", targetBinding: "DB_TARGET" }),
    });
    expect(needTwo.status).toBe(400);

    const samePhys = createHarness({ samePhysical: true });
    const sameBinding = await samePhys.req("/v1/admin/db-migrator/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceBinding: "DB", targetBinding: "DB" }),
    });
    expect(sameBinding.status).toBe(400);

    const physRes = await samePhys.req("/v1/admin/db-migrator/start", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Rin-Locale": "zh-CN" },
      body: JSON.stringify({ sourceBinding: "DB", targetBinding: "DB_TARGET" }),
    });
    expect(physRes.status).toBe(400);
    const physBody = (await physRes.json()) as { error: { messageKey: string; message: string } };
    expect(physBody.error.messageKey).toBe("dbMigrator.samePhysicalDatabase");
    expect(physBody.error.message).toContain("物理 D1");
  });

  test("migrates FK tables, WITHOUT ROWID, FTS5, views/triggers/indexes in queue chunks", async () => {
    const { sourceSqlite, targetSqlite, queue, env, req } = createHarness({
      withTarget: true,
      prefillTarget: true,
    });

    const insProject = sourceSqlite.prepare("INSERT INTO projects (slug, name) VALUES (?, ?)");
    for (let i = 1; i <= 32; i += 1) {
      insProject.run(`proj-${i}`, `Project ${i}`);
    }
    const insTask = sourceSqlite.prepare("INSERT INTO tasks (project_id, title) VALUES (?, ?)");
    insTask.run(1, "Alpha task");
    insTask.run(2, "Beta task");

    const insKv = sourceSqlite.prepare("INSERT INTO kv_store (k, v) VALUES (?, ?)");
    for (let i = 1; i <= 30; i += 1) {
      insKv.run(`k-${String(i).padStart(2, "0")}`, `val-${i}`);
    }
    sourceSqlite
      .prepare("INSERT INTO docs_fts (title, body) VALUES (?, ?)")
      .run("APAC Migration", "Chunked Cloudflare Queue D1 transfer");

    const conflict = await req("/v1/admin/db-migrator/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceBinding: "DB", targetBinding: "DB_TARGET" }),
    });
    expect(conflict.status).toBe(409);

    const startRes = await req("/v1/admin/db-migrator/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sourceBinding: "DB",
        targetBinding: "DB_TARGET",
        overwriteTarget: true,
      }),
    });
    expect(startRes.status).toBe(202);
    expect(queue.messages).toHaveLength(1);

    const seenTasks: string[] = [];
    while (queue.messages.length > 0) {
      const batch = queue.messages.splice(0, 1);
      seenTasks.push((batch[0]!.body as { type: string }).type);
      await handleQueue(
        { messages: batch } as unknown as MessageBatch<unknown>,
        env,
        {} as ExecutionContext,
        MIGRATOR_PLUGINS,
      );
    }

    expect(seenTasks).toContain("db-migrator:prepare");
    expect(seenTasks.filter((t) => t === "db-migrator:copy-chunk").length).toBeGreaterThanOrEqual(
      4,
    );
    expect(seenTasks[seenTasks.length - 1]).toBe("db-migrator:verify");

    const status = (await (
      await req("/v1/admin/db-migrator/status")
    ).json()) as DbMigratorStatusResponse;
    expect(status.job?.status).toBe("completed");
    expect(status.job?.tables.every((t) => t.verified)).toBe(true);

    expect(
      targetSqlite!
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'legacy_tbl'")
        .get(),
    ).toBeNull();
    expect(
      (targetSqlite!.prepare("SELECT COUNT(*) AS cnt FROM projects").get() as { cnt: number }).cnt,
    ).toBe(32);
    expect(
      (targetSqlite!.prepare("SELECT COUNT(*) AS cnt FROM tasks").get() as { cnt: number }).cnt,
    ).toBe(2);
    expect(
      (targetSqlite!.prepare("SELECT COUNT(*) AS cnt FROM kv_store").get() as { cnt: number }).cnt,
    ).toBe(30);
    expect(
      targetSqlite!.prepare("SELECT key FROM site_settings WHERE key = ?").get(DB_MIGRATOR_JOB_KEY),
    ).toBeNull();

    const ftsHit = targetSqlite!
      .prepare("SELECT title FROM docs_fts WHERE docs_fts MATCH ?")
      .get("Cloudflare") as { title: string } | null;
    expect(ftsHit?.title).toBe("APAC Migration");

    const viewRow = targetSqlite!
      .prepare("SELECT task_count FROM project_task_counts WHERE slug = 'proj-1'")
      .get() as { task_count: number } | null;
    expect(viewRow?.task_count).toBe(1);

    const objs = targetSqlite!
      .prepare("SELECT type, name FROM sqlite_master WHERE type IN ('index', 'view', 'trigger')")
      .all() as Array<{ type: string; name: string }>;
    expect(objs.some((o) => o.type === "index" && o.name === "idx_tasks_project")).toBe(true);
    expect(objs.some((o) => o.type === "view" && o.name === "project_task_counts")).toBe(true);
    expect(objs.some((o) => o.type === "trigger" && o.name === "trg_tasks_bump")).toBe(true);
  });

  test("POST /cancel halts migration and DELETE /job clears non-running job", async () => {
    const { queue, env, req } = createHarness({ withTarget: true });

    const startRes = await req("/v1/admin/db-migrator/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceBinding: "DB", targetBinding: "DB_TARGET" }),
    });
    expect(startRes.status).toBe(202);

    const delRunning = await req("/v1/admin/db-migrator/job", { method: "DELETE" });
    expect(delRunning.status).toBe(409);

    const cancelRes = await req("/v1/admin/db-migrator/cancel", { method: "POST" });
    expect(cancelRes.status).toBe(200);

    while (queue.messages.length > 0) {
      const batch = queue.messages.splice(0, queue.messages.length);
      await handleQueue(
        { messages: batch } as unknown as MessageBatch<unknown>,
        env,
        {} as ExecutionContext,
        MIGRATOR_PLUGINS,
      );
    }

    const cancelledStatus = (await (
      await req("/v1/admin/db-migrator/status")
    ).json()) as DbMigratorStatusResponse;
    expect(cancelledStatus.job?.status).toBe("cancelled");

    const delAfterCancel = await req("/v1/admin/db-migrator/job", { method: "DELETE" });
    expect(delAfterCancel.status).toBe(200);

    const clearedStatus = (await (
      await req("/v1/admin/db-migrator/status")
    ).json()) as DbMigratorStatusResponse;
    expect(clearedStatus.job).toBeNull();
  });

  test("preserves job state across multi-chunk prepare, copy, and verify when targetBinding is primary DB with overwriteTarget=true", async () => {
    const sourceSqlite = createGenericSourceDb();
    sourceSqlite
      .prepare(
        "INSERT OR REPLACE INTO site_settings (key, value_json, is_public, updated_at) VALUES (?, ?, ?, ?)",
      )
      .run("site.name", JSON.stringify("Migrated Source"), 1, "2026-02-01T00:00:00.000Z");
    sourceSqlite
      .prepare(
        "INSERT INTO site_settings (key, value_json, is_public, updated_at) VALUES (?, ?, ?, ?)",
      )
      .run("new.only", JSON.stringify("fresh"), 0, "2026-02-01T00:00:00.000Z");
    sourceSqlite
      .prepare("INSERT INTO projects (slug, name) VALUES (?, ?)")
      .run("primary-proj", "Primary Project");
    sourceSqlite
      .prepare("INSERT INTO tasks (project_id, title) VALUES (?, ?)")
      .run(1, "Primary Task");

    // Primary DB (env.DB) has site_settings plus >8 legacy tables so DROP/CREATE spans multiple DDL_CHUNK_SIZE=8 chunks.
    const primarySqlite = new Database(":memory:");
    primarySqlite.exec(`
      CREATE TABLE site_settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        is_public INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );
    `);
    primarySqlite
      .prepare(
        "INSERT INTO site_settings (key, value_json, is_public, updated_at) VALUES (?, ?, ?, ?)",
      )
      .run("site.name", JSON.stringify("Old Primary"), 1, "2026-01-01T00:00:00.000Z");
    primarySqlite
      .prepare(
        "INSERT INTO site_settings (key, value_json, is_public, updated_at) VALUES (?, ?, ?, ?)",
      )
      .run("old.only", JSON.stringify("stale"), 0, "2026-01-01T00:00:00.000Z");
    for (let i = 1; i <= 9; i += 1) {
      primarySqlite.exec(`CREATE TABLE legacy_${i} (id INTEGER PRIMARY KEY, val TEXT);`);
    }

    const primaryD1 = createTestD1(primarySqlite);
    const sourceD1 = createTestD1(sourceSqlite);
    const queue = createMockTaskQueue();
    const env = {
      DB: primaryD1,
      DB_SOURCE: sourceD1,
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

    const req = (path: string, init?: RequestInit) =>
      app.fetch(new Request(`https://openrin.example${path}`, init), env);

    const startRes = await req("/v1/admin/db-migrator/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sourceBinding: "DB_SOURCE",
        targetBinding: "DB",
        overwriteTarget: true,
      }),
    });
    expect(startRes.status).toBe(202);
    const startBody = (await startRes.json()) as { ok: true; job: DbMigrationJobDTO };
    expect(startBody.job.dropStatements.length).toBeGreaterThan(8);
    expect(startBody.job.dropStatements).toContain('DROP TABLE IF EXISTS "site_settings"');

    let prepareCount = 0;
    while (queue.messages.length > 0) {
      const batch = queue.messages.splice(0, 1);
      const msgType = (batch[0]!.body as { type: string }).type;
      await handleQueue(
        { messages: batch } as unknown as MessageBatch<unknown>,
        env,
        {} as ExecutionContext,
        MIGRATOR_PLUGINS,
      );
      if (msgType === TASK_PREPARE) {
        prepareCount += 1;
        // Job state on primary DB must never disappear between prepare chunks.
        const midJob = await readMigrationJob(primaryD1);
        expect(midJob).not.toBeNull();
        expect(midJob?.status).toBe("running");
      }
    }

    expect(prepareCount).toBeGreaterThanOrEqual(2);

    const finalStatus = (await (
      await req("/v1/admin/db-migrator/status")
    ).json()) as DbMigratorStatusResponse;
    expect(finalStatus.job?.status).toBe("completed");
    expect(finalStatus.job?.phase).toBe("completed");
    expect(finalStatus.job?.tables.every((t) => t.verified)).toBe(true);

    // Legacy tables and stale primary site_settings rows must be wiped, while source rows are migrated.
    expect(
      primarySqlite
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'legacy_%'")
        .all(),
    ).toEqual([]);
    const siteNameRow = primarySqlite
      .prepare("SELECT value_json FROM site_settings WHERE key = ?")
      .get("site.name") as { value_json: string } | null;
    expect(JSON.parse(siteNameRow?.value_json ?? "null")).toBe("Migrated Source");
    expect(
      primarySqlite.prepare("SELECT key FROM site_settings WHERE key = ?").get("new.only"),
    ).not.toBeNull();
    expect(
      primarySqlite.prepare("SELECT key FROM site_settings WHERE key = ?").get("old.only"),
    ).toBeNull();
    expect(
      (primarySqlite.prepare("SELECT COUNT(*) AS cnt FROM projects").get() as { cnt: number }).cnt,
    ).toBe(1);
    expect(
      (primarySqlite.prepare("SELECT COUNT(*) AS cnt FROM tasks").get() as { cnt: number }).cnt,
    ).toBe(1);
  });

  test("handlePrepareTask preserves job state when primary DB is overwritten by a source without site_settings", async () => {
    const primarySqlite = new Database(":memory:");
    primarySqlite.exec(`
      CREATE TABLE site_settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        is_public INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE legacy_old (id INTEGER PRIMARY KEY);
    `);
    primarySqlite
      .prepare(
        "INSERT INTO site_settings (key, value_json, is_public, updated_at) VALUES (?, ?, ?, ?)",
      )
      .run("stale.setting", JSON.stringify("old"), 0, "2026-01-01T00:00:00.000Z");

    const primaryD1 = createTestD1(primarySqlite);
    const queue = createMockTaskQueue();
    const env = {
      DB: primaryD1,
      TASK_QUEUE: queue.binding,
    } as unknown as RinEnv;

    const now = new Date().toISOString();
    const job: DbMigrationJobDTO = {
      id: "primary-no-site-settings",
      sourceBinding: "DB_SOURCE",
      targetBinding: "DB",
      overwriteTarget: true,
      status: "running",
      phase: "preparing",
      totalTables: 1,
      totalRows: 0,
      copiedRows: 0,
      ddlStatements: ['CREATE TABLE IF NOT EXISTS "only_items" (id INTEGER PRIMARY KEY)'],
      dropStatements: ['DROP TABLE IF EXISTS "legacy_old"', 'DROP TABLE IF EXISTS "site_settings"'],
      tables: [
        {
          name: "only_items",
          columns: ["id"],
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
    expect(updatedJob).not.toBeNull();
    expect(updatedJob?.phase).toBe("verifying");
    expect(
      primarySqlite.prepare("SELECT key FROM site_settings WHERE key = ?").get("stale.setting"),
    ).toBeNull();
    expect(
      primarySqlite
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'legacy_old'")
        .get(),
    ).toBeNull();
    expect(
      primarySqlite
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'only_items'")
        .get(),
    ).not.toBeNull();
  });
});
