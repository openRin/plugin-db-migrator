import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { RinPluginManifestSchema, type SupportedLocale, v } from "@openrin/contracts";
import { isServerErrorKey, translateServerError } from "@openrin/i18n/errors";
import { handleQueue } from "@openrin/server/runtime";
import {
  DB_MIGRATOR_SERVER_ERRORS,
  type DbMigratorServerErrorKey,
  registerDbMigratorServerErrors,
} from "../server/errors.ts";
import { DB_MIGRATOR_JOB_KEY, type DbMigratorStatusResponse } from "../server/types.ts";
import { createHarness, MIGRATOR_PLUGINS } from "./test-helpers.ts";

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
    expect(seenTasks.filter((t) => t === "db-migrator:copy-chunk").length).toBeGreaterThanOrEqual(4);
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
});
