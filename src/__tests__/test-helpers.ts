import { Database } from "bun:sqlite";
import { Router } from "@openrin/contracts/router";
import type { RegisteredServerPluginEntry, RinEnv, ServerEnv } from "@openrin/server";
import { handleAppError } from "@openrin/server/errors";
import { createDbMigratorRoutes } from "../server/routes.ts";
import dbMigratorServerPlugin from "../server.ts";

export function createTestD1(sqlite: Database): D1Database {
  const makePrepared = (sql: string, args: unknown[] = []) => {
    const isQuery = /^\s*(SELECT|PRAGMA|WITH)\b/i.test(sql);
    return {
      bind(...nextArgs: unknown[]) {
        return makePrepared(sql, nextArgs);
      },
      async first<T = Record<string, unknown>>() {
        const stmt = sqlite.prepare(sql);
        return (stmt.get(...(args as never[])) as T | undefined) ?? null;
      },
      async all<T = Record<string, unknown>>() {
        const stmt = sqlite.prepare(sql);
        return { results: stmt.all(...(args as never[])) as T[], success: true, meta: {} };
      },
      async run() {
        const stmt = sqlite.prepare(sql);
        stmt.run(...(args as never[]));
        return { results: [], success: true, meta: {} };
      },
      _execBatch() {
        const stmt = sqlite.prepare(sql);
        if (isQuery) {
          return { results: stmt.all(...(args as never[])), success: true, meta: {} };
        }
        stmt.run(...(args as never[]));
        return { results: [], success: true, meta: {} };
      },
    };
  };

  return {
    prepare(sql: string) {
      return makePrepared(sql);
    },
    async batch(stmts: Array<{ _execBatch: () => unknown }>) {
      return stmts.map((s) => s._execBatch());
    },
  } as unknown as D1Database;
}

export function createMockTaskQueue() {
  const messages: Array<{
    body: unknown;
    attempts: number;
    ack: () => void;
    retry: () => void;
  }> = [];

  const binding = {
    async send(body: unknown) {
      messages.push({ body, attempts: 1, ack() {}, retry() {} });
    },
    async sendBatch(items: Array<{ body: unknown }>) {
      for (const item of items) {
        messages.push({ body: item.body, attempts: 1, ack() {}, retry() {} });
      }
    },
  } as unknown as Queue;

  return { messages, binding };
}

export const MIGRATOR_PLUGINS: readonly RegisteredServerPluginEntry[] = [
  {
    id: dbMigratorServerPlugin.id,
    defaultEnabled: true,
    manifest: {
      id: dbMigratorServerPlugin.id,
      name: dbMigratorServerPlugin.name ?? dbMigratorServerPlugin.id,
      description: dbMigratorServerPlugin.description ?? "",
      defaultEnabled: true,
      slots: [],
      community: true,
    },
    load: () => dbMigratorServerPlugin,
  },
];

export function createGenericSourceDb(): Database {
  const sqlite = new Database(":memory:");
  sqlite.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE site_settings (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      is_public INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE projects (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      slug TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      updated_count INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      title TEXT NOT NULL
    );
    CREATE INDEX idx_tasks_project ON tasks(project_id);
    CREATE TABLE kv_store (
      k TEXT PRIMARY KEY,
      v TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE VIRTUAL TABLE docs_fts USING fts5(title, body);
    CREATE VIEW project_task_counts AS
      SELECT p.slug AS slug, COUNT(t.id) AS task_count
      FROM projects p LEFT JOIN tasks t ON t.project_id = p.id
      GROUP BY p.id;
    CREATE TRIGGER trg_tasks_bump AFTER INSERT ON tasks
    BEGIN
      UPDATE projects SET updated_count = updated_count + 1 WHERE id = NEW.project_id;
    END;
  `);
  sqlite
    .prepare(
      "INSERT INTO site_settings (key, value_json, is_public, updated_at) VALUES (?, ?, ?, ?)",
    )
    .run("site.name", JSON.stringify("OpenRin App"), 1, "2026-01-01T00:00:00.000Z");
  return sqlite;
}

export function createHarness(options?: {
  withTarget?: boolean;
  prefillTarget?: boolean;
  samePhysical?: boolean;
}) {
  const sourceSqlite = createGenericSourceDb();
  const sourceD1 = createTestD1(sourceSqlite);
  const targetSqlite =
    options?.withTarget === false || options?.samePhysical ? null : new Database(":memory:");
  if (targetSqlite && options?.prefillTarget) {
    targetSqlite.exec("CREATE TABLE legacy_tbl (id INTEGER PRIMARY KEY, val TEXT);");
    targetSqlite.prepare("INSERT INTO legacy_tbl (id, val) VALUES (1, 'old')").run();
  }
  const targetD1 = options?.samePhysical
    ? sourceD1
    : targetSqlite
      ? createTestD1(targetSqlite)
      : undefined;

  const queue = createMockTaskQueue();
  const env = {
    DB: sourceD1,
    ...(targetD1 ? { DB_TARGET: targetD1 } : {}),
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

  return { sourceSqlite, targetSqlite, queue, env, req };
}
