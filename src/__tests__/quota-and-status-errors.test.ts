import { Database } from "bun:sqlite";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { Router } from "@openrin/contracts/router";
import type { RinEnv, ServerEnv } from "@openrin/server";
import { handleAppError } from "@openrin/server/errors";
import { handleQueue } from "@openrin/server/runtime";
import {
  handleCopyChunkTask,
  handlePrepareTask,
  handleVerifyTask,
  isD1ReadOnlyOrQuotaError,
  readMigrationJob,
  writeMigrationJob,
} from "../server/engine.ts";
import { createDbMigratorRoutes } from "../server/routes.ts";
import { introspectDropStatements, summarizeBinding } from "../server/schema.ts";
import {
  DB_MIGRATOR_JOB_KEY,
  type DbMigrationJobDTO,
  type DbMigratorStatusResponse,
  TASK_COPY_CHUNK,
  TASK_PREPARE,
  TASK_VERIFY,
} from "../server/types.ts";
import { createMockTaskQueue, createTestD1, MIGRATOR_PLUGINS } from "./test-helpers.ts";

const D1_WRITE_QUOTA_ERR =
  "D1_ERROR: Your account has exceeded D1's free tier daily row write limit.";

function createSiteSettingsDb(): { sqlite: Database; d1: D1Database } {
  const sqlite = new Database(":memory:");
  sqlite.exec(`
    CREATE TABLE site_settings (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      is_public INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );
  `);
  return { sqlite, d1: createTestD1(sqlite) };
}

function makeRunningJob(overrides?: Partial<DbMigrationJobDTO>): DbMigrationJobDTO {
  const now = new Date().toISOString();
  return {
    id: "quota-test-job",
    sourceBinding: "DB_SOURCE",
    targetBinding: "DB_TARGET",
    overwriteTarget: false,
    status: "running",
    phase: "preparing",
    totalTables: 1,
    totalRows: 1,
    copiedRows: 0,
    ddlStatements: ['CREATE TABLE IF NOT EXISTS "items" (id INTEGER PRIMARY KEY)'],
    dropStatements: [],
    tables: [
      {
        name: "items",
        columns: ["id"],
        pkColumns: ["id"],
        hasRowId: true,
        isVirtualFts: false,
        sourceRows: 1,
        copiedRows: 0,
        targetRows: null,
        verified: false,
      },
    ],
    error: null,
    startedAt: now,
    updatedAt: now,
    finishedAt: null,
    ...overrides,
  };
}

function createThrowingD1(err: Error): D1Database {
  const makePrepared = () => ({
    bind: () => makePrepared(),
    first: async () => {
      throw err;
    },
    all: async () => {
      throw err;
    },
    run: async () => {
      throw err;
    },
  });
  return {
    prepare: () => makePrepared(),
    batch: async () => {
      throw err;
    },
  } as unknown as D1Database;
}

describe("db-migrator queue quota ack and status/job error visibility", () => {
  const spies: Array<{ mockRestore: () => void }> = [];

  afterEach(() => {
    while (spies.length > 0) {
      spies.pop()?.mockRestore();
    }
  });

  test("isD1ReadOnlyOrQuotaError detects direct, read-only, and cause-chained errors within depth 5 safely", () => {
    expect(isD1ReadOnlyOrQuotaError(new Error(D1_WRITE_QUOTA_ERR))).toBe(true);
    expect(isD1ReadOnlyOrQuotaError(new Error("D1_ERROR: daily row read limit exceeded"))).toBe(
      true,
    );
    expect(isD1ReadOnlyOrQuotaError(new Error("D1_ERROR: database exceeded storage limit"))).toBe(
      true,
    );
    expect(isD1ReadOnlyOrQuotaError(new Error("attempt to write a readonly database"))).toBe(true);
    expect(isD1ReadOnlyOrQuotaError(new Error("SQLITE_READONLY"))).toBe(true);
    expect(isD1ReadOnlyOrQuotaError(new Error("database is read-only"))).toBe(true);
    expect(isD1ReadOnlyOrQuotaError(new Error("cannot write"))).toBe(true);

    // Depth 5 cause chain matches
    let depth5: Error = new Error(D1_WRITE_QUOTA_ERR);
    for (let i = 1; i <= 5; i += 1) {
      depth5 = new Error(`wrapper-${i}`, { cause: depth5 });
    }
    expect(isD1ReadOnlyOrQuotaError(depth5)).toBe(true);

    // Depth 6 cause chain stops at max depth 5
    const depth6 = new Error("wrapper-6", { cause: depth5 });
    expect(isD1ReadOnlyOrQuotaError(depth6)).toBe(false);

    // Cyclic cause chain terminates without throwing
    const cyclic: { message: string; cause?: unknown } = { message: "cyclic failure" };
    cyclic.cause = cyclic;
    expect(isD1ReadOnlyOrQuotaError(cyclic)).toBe(false);

    // Unrelated / nullish values return false
    expect(isD1ReadOnlyOrQuotaError(new Error("D1_ERROR: no such column: foo"))).toBe(false);
    expect(isD1ReadOnlyOrQuotaError(new Error("Network timeout"))).toBe(false);
    expect(isD1ReadOnlyOrQuotaError(null)).toBe(false);
    expect(isD1ReadOnlyOrQuotaError(undefined)).toBe(false);
  });

  test("prepare, copy, and verify ack D1 quota errors cleanly on non-final attempts while rethrowing transient errors", async () => {
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    spies.push(warnSpy);

    const quotaErr = new Error("wrapped quota failure", { cause: new Error(D1_WRITE_QUOTA_ERR) });
    const transientErr = new Error("D1_ERROR: temporary network reset");

    // 1. handlePrepareTask
    {
      const control = createSiteSettingsDb();
      const job = makeRunningJob({ phase: "preparing" });
      await writeMigrationJob(control.d1, job);
      const queue = createMockTaskQueue();

      const quotaEnv = {
        DB: control.d1,
        DB_TARGET: createThrowingD1(quotaErr),
        TASK_QUEUE: queue.binding,
      } as unknown as RinEnv;
      await expect(
        handlePrepareTask(quotaEnv, { jobId: job.id, stepIndex: 0 }, false),
      ).resolves.toBeUndefined();
      expect((await readMigrationJob(control.d1))?.status).toBe("failed");

      await writeMigrationJob(control.d1, job);
      const transientEnv = {
        DB: control.d1,
        DB_TARGET: createThrowingD1(transientErr),
        TASK_QUEUE: queue.binding,
      } as unknown as RinEnv;
      await expect(
        handlePrepareTask(transientEnv, { jobId: job.id, stepIndex: 0 }, false),
      ).rejects.toThrow("temporary network reset");
    }

    // 2. handleCopyChunkTask
    {
      const control = createSiteSettingsDb();
      const job = makeRunningJob({ phase: "copying", ddlStatements: [] });
      await writeMigrationJob(control.d1, job);
      const queue = createMockTaskQueue();

      const quotaEnv = {
        DB: control.d1,
        DB_SOURCE: createThrowingD1(quotaErr),
        DB_TARGET: createSiteSettingsDb().d1,
        TASK_QUEUE: queue.binding,
      } as unknown as RinEnv;
      await expect(
        handleCopyChunkTask(quotaEnv, { jobId: job.id, tableIndex: 0 }, false),
      ).resolves.toBeUndefined();
      expect((await readMigrationJob(control.d1))?.status).toBe("failed");

      await writeMigrationJob(control.d1, job);
      const transientEnv = {
        DB: control.d1,
        DB_SOURCE: createThrowingD1(transientErr),
        DB_TARGET: createSiteSettingsDb().d1,
        TASK_QUEUE: queue.binding,
      } as unknown as RinEnv;
      await expect(
        handleCopyChunkTask(transientEnv, { jobId: job.id, tableIndex: 0 }, false),
      ).rejects.toThrow("temporary network reset");
    }

    // 3. handleVerifyTask
    {
      const control = createSiteSettingsDb();
      const job = makeRunningJob({ phase: "verifying", ddlStatements: [] });
      await writeMigrationJob(control.d1, job);
      const queue = createMockTaskQueue();

      const quotaEnv = {
        DB: control.d1,
        DB_SOURCE: createThrowingD1(quotaErr),
        DB_TARGET: createSiteSettingsDb().d1,
        TASK_QUEUE: queue.binding,
      } as unknown as RinEnv;
      await expect(
        handleVerifyTask(quotaEnv, { jobId: job.id, tableIndex: 0 }, false),
      ).resolves.toBeUndefined();
      expect((await readMigrationJob(control.d1))?.status).toBe("failed");

      await writeMigrationJob(control.d1, job);
      const transientEnv = {
        DB: control.d1,
        DB_SOURCE: createThrowingD1(transientErr),
        DB_TARGET: createSiteSettingsDb().d1,
        TASK_QUEUE: queue.binding,
      } as unknown as RinEnv;
      await expect(
        handleVerifyTask(transientEnv, { jobId: job.id, tableIndex: 0 }, false),
      ).rejects.toThrow("temporary network reset");
    }

    expect(warnSpy).toHaveBeenCalled();
  });

  test("handleQueue calls message.ack() instead of message.retry() when D1 quota is exceeded on attempt 1", async () => {
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = spyOn(console, "error").mockImplementation(() => {});
    spies.push(warnSpy, errorSpy);

    const quotaErr = new Error(D1_WRITE_QUOTA_ERR);
    const quotaDb = createThrowingD1(quotaErr);

    // Case A: control DB works for reconcileForQueue, target/source throws quota error
    {
      const control = createSiteSettingsDb();
      const job = makeRunningJob({ phase: "preparing" });
      await writeMigrationJob(control.d1, job);
      const env = {
        DB: control.d1,
        DB_SOURCE: quotaDb,
        DB_TARGET: quotaDb,
        TASK_QUEUE: createMockTaskQueue().binding,
      } as unknown as RinEnv;

      for (const taskType of [TASK_PREPARE, TASK_COPY_CHUNK, TASK_VERIFY]) {
        await writeMigrationJob(control.d1, job);
        let acked = false;
        let retried = false;
        await handleQueue(
          {
            messages: [
              {
                body: { type: taskType, data: { jobId: job.id } },
                attempts: 1,
                ack: () => {
                  acked = true;
                },
                retry: () => {
                  retried = true;
                },
              },
            ],
          } as unknown as MessageBatch<unknown>,
          env,
          {} as ExecutionContext,
          MIGRATOR_PLUGINS,
        );
        expect(acked).toBe(true);
        expect(retried).toBe(false);
      }
    }

    // Case B: control DB throws quota error specifically when reading/writing migration job state
    {
      const base = createSiteSettingsDb();
      const controlD1 = {
        prepare(sql: string) {
          const stmt = base.d1.prepare(sql);
          const wrap = (prepared: D1PreparedStatement): D1PreparedStatement =>
            ({
              bind(...args: unknown[]) {
                if (args.includes(DB_MIGRATOR_JOB_KEY)) {
                  return {
                    first: async () => {
                      throw quotaErr;
                    },
                    run: async () => {
                      throw quotaErr;
                    },
                    all: async () => {
                      throw quotaErr;
                    },
                  } as unknown as D1PreparedStatement;
                }
                return wrap(prepared.bind(...args));
              },
              first: () => prepared.first(),
              all: () => prepared.all(),
              run: () => prepared.run(),
            }) as unknown as D1PreparedStatement;
          return wrap(stmt);
        },
        batch: (stmts: D1PreparedStatement[]) => base.d1.batch(stmts),
      } as unknown as D1Database;

      const env = {
        DB: controlD1,
        TASK_QUEUE: createMockTaskQueue().binding,
      } as unknown as RinEnv;

      let acked = false;
      let retried = false;
      await handleQueue(
        {
          messages: [
            {
              body: { type: TASK_PREPARE, data: { jobId: "j-quota-read" } },
              attempts: 1,
              ack: () => {
                acked = true;
              },
              retry: () => {
                retried = true;
              },
            },
          ],
        } as unknown as MessageBatch<unknown>,
        env,
        {} as ExecutionContext,
        MIGRATOR_PLUGINS,
      );
      expect(acked).toBe(true);
      expect(retried).toBe(false);
    }

    // Case C: write failure during failJob with quota error logs warning, not console.error
    {
      const base = createSiteSettingsDb();
      const job = makeRunningJob({ phase: "preparing" });
      await writeMigrationJob(base.d1, job);
      const readOnlyWriteDb = {
        prepare(sql: string) {
          const isWrite = /^\s*INSERT\b/i.test(sql);
          if (isWrite) {
            return {
              bind: () => ({
                run: async () => {
                  throw quotaErr;
                },
              }),
            } as unknown as D1PreparedStatement;
          }
          return base.d1.prepare(sql);
        },
        batch: (stmts: D1PreparedStatement[]) => base.d1.batch(stmts),
      } as unknown as D1Database;

      const env = {
        DB: readOnlyWriteDb,
        DB_TARGET: quotaDb,
        TASK_QUEUE: createMockTaskQueue().binding,
      } as unknown as RinEnv;

      errorSpy.mockClear();
      await expect(
        handlePrepareTask(env, { jobId: job.id, stepIndex: 0 }, false),
      ).resolves.toBeUndefined();
      expect(errorSpy).not.toHaveBeenCalled();
    }

    expect(warnSpy).toHaveBeenCalled();
  });

  test("readMigrationJob returns null only on missing site_settings and warns + rethrows on unexpected errors", async () => {
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    spies.push(warnSpy);

    // Bare DB lacking site_settings -> returns null quietly
    const bareDb = new Database(":memory:");
    bareDb.exec("CREATE TABLE items (id INTEGER PRIMARY KEY);");
    await expect(readMigrationJob(createTestD1(bareDb))).resolves.toBeNull();
    expect(warnSpy).not.toHaveBeenCalled();

    // Unexpected DB error -> logs warning and rethrows
    const lockedDb = createThrowingD1(new Error("D1_ERROR: database is locked"));
    await expect(readMigrationJob(lockedDb)).rejects.toThrow("database is locked");
    expect(warnSpy).toHaveBeenCalledTimes(1);

    // Corrupted JSON in site_settings -> logs warning and rethrows
    const corrupt = createSiteSettingsDb();
    corrupt.sqlite
      .prepare(
        "INSERT INTO site_settings (key, value_json, is_public, updated_at) VALUES (?, ?, 0, ?)",
      )
      .run(DB_MIGRATOR_JOB_KEY, "{not-valid-json", "2026-01-01T00:00:00.000Z");
    await expect(readMigrationJob(corrupt.d1)).rejects.toThrow();
    expect(warnSpy).toHaveBeenCalledTimes(2);
  });

  test("GET /status logs warning and surfaces error flag instead of reporting 0 tables/rows when summarizeBinding fails", async () => {
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    spies.push(warnSpy);

    const healthy = createSiteSettingsDb();
    const broken = createThrowingD1(new Error("D1_ERROR: daily row read limit exceeded"));

    const env = {
      DB: healthy.d1,
      DB_TARGET: broken,
      TASK_QUEUE: createMockTaskQueue().binding,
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
      new Request("https://openrin.example/v1/admin/db-migrator/status"),
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as DbMigratorStatusResponse;

    const primarySummary = body.bindings.find((b) => b.bindingName === "DB");
    const targetSummary = body.bindings.find((b) => b.bindingName === "DB_TARGET");

    expect(primarySummary).toEqual({
      bindingName: "DB",
      isPrimary: true,
      tableCount: 1,
      totalRows: 0,
    });
    expect(targetSummary).toEqual({
      bindingName: "DB_TARGET",
      isPrimary: false,
      tableCount: -1,
      totalRows: -1,
      error: "D1_ERROR: daily row read limit exceeded",
    });
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });

  test("summarizeBinding and introspectDropStatements rethrow D1 quota errors instead of swallowing to 0 or null", async () => {
    const quotaErr = new Error(D1_WRITE_QUOTA_ERR);
    const wrappedQuotaErr = new Error("wrapped quota", { cause: quotaErr });

    // 1. summarizeBinding rethrows when batch() fails with quota error
    {
      const { d1 } = createSiteSettingsDb();
      const batchQuotaDb = {
        prepare: (sql: string) => d1.prepare(sql),
        batch: async () => {
          throw quotaErr;
        },
      } as unknown as D1Database;
      await expect(summarizeBinding(batchQuotaDb)).rejects.toThrow("daily row write limit");
    }

    // 2. summarizeBinding rethrows when batch() fails transiently and fallback countTableRows() hits quota error
    {
      const { d1 } = createSiteSettingsDb();
      const fallbackQuotaDb = {
        prepare: (sql: string) => {
          if (/SELECT\s+COUNT\(\*\)/i.test(sql)) {
            const stmt = {
              bind: () => stmt,
              first: async () => {
                throw wrappedQuotaErr;
              },
            };
            return stmt as unknown as D1PreparedStatement;
          }
          return d1.prepare(sql);
        },
        batch: async () => {
          throw new Error("transient batch failure");
        },
      } as unknown as D1Database;
      await expect(summarizeBinding(fallbackQuotaDb)).rejects.toThrow("wrapped quota");
    }

    // 3. summarizeBinding still falls back to 0 for non-quota count errors
    {
      const { d1 } = createSiteSettingsDb();
      const nonQuotaDb = {
        prepare: (sql: string) => {
          if (/SELECT\s+COUNT\(\*\)/i.test(sql)) {
            const stmt = {
              bind: () => stmt,
              first: async () => {
                throw new Error("transient count failure");
              },
            };
            return stmt as unknown as D1PreparedStatement;
          }
          return d1.prepare(sql);
        },
        batch: async () => {
          throw new Error("transient batch failure");
        },
      } as unknown as D1Database;
      await expect(summarizeBinding(nonQuotaDb)).resolves.toEqual({ tableCount: 1, totalRows: 0 });
    }

    // 4. introspectDropStatements rethrows when PRAGMA foreign_key_list batch hits quota error
    {
      const { d1 } = createSiteSettingsDb();
      const fkQuotaDb = {
        prepare: (sql: string) => d1.prepare(sql),
        batch: async () => {
          throw quotaErr;
        },
      } as unknown as D1Database;
      await expect(introspectDropStatements(fkQuotaDb)).rejects.toThrow("daily row write limit");
    }
  });

  test("handleVerifyTask fails job cleanly on target D1 quota error instead of swallowing to null/-1", async () => {
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    spies.push(warnSpy);
    const quotaErr = new Error(D1_WRITE_QUOTA_ERR);

    // Case A: targetDb.batch throws quota error
    {
      const control = createSiteSettingsDb();
      const source = createSiteSettingsDb();
      source.sqlite.exec(
        "CREATE TABLE items (id INTEGER PRIMARY KEY); INSERT INTO items VALUES (1);",
      );
      const job = makeRunningJob({ phase: "verifying", ddlStatements: [] });
      await writeMigrationJob(control.d1, job);

      const targetQuotaDb = {
        prepare: (sql: string) => source.d1.prepare(sql),
        batch: async () => {
          throw quotaErr;
        },
      } as unknown as D1Database;

      const env = {
        DB: control.d1,
        DB_SOURCE: source.d1,
        DB_TARGET: targetQuotaDb,
        TASK_QUEUE: createMockTaskQueue().binding,
      } as unknown as RinEnv;

      await expect(
        handleVerifyTask(env, { jobId: job.id, tableIndex: 0 }, false),
      ).resolves.toBeUndefined();
      const saved = await readMigrationJob(control.d1);
      expect(saved?.status).toBe("failed");
      expect(saved?.error).toContain("daily row write limit");
    }

    // Case B: targetDb.batch fails transiently and fallback countTableRows throws quota error
    {
      const control = createSiteSettingsDb();
      const source = createSiteSettingsDb();
      source.sqlite.exec(
        "CREATE TABLE items (id INTEGER PRIMARY KEY); INSERT INTO items VALUES (1);",
      );
      const job = makeRunningJob({ phase: "verifying", ddlStatements: [] });
      await writeMigrationJob(control.d1, job);

      const targetFallbackQuotaDb = {
        prepare: (sql: string) => {
          if (/SELECT\s+COUNT\(\*\)/i.test(sql)) {
            const stmt = {
              bind: () => stmt,
              first: async () => {
                throw quotaErr;
              },
            };
            return stmt as unknown as D1PreparedStatement;
          }
          return source.d1.prepare(sql);
        },
        batch: async () => {
          throw new Error("transient target batch failure");
        },
      } as unknown as D1Database;

      const env = {
        DB: control.d1,
        DB_SOURCE: source.d1,
        DB_TARGET: targetFallbackQuotaDb,
        TASK_QUEUE: createMockTaskQueue().binding,
      } as unknown as RinEnv;

      await expect(
        handleVerifyTask(env, { jobId: job.id, tableIndex: 0 }, false),
      ).resolves.toBeUndefined();
      const saved = await readMigrationJob(control.d1);
      expect(saved?.status).toBe("failed");
      expect(saved?.error).toContain("daily row write limit");
    }
  });

  test("admin routes return 503 with X-Rin-Degraded and skipD1Bookmark on D1 quota errors", async () => {
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    spies.push(warnSpy);
    const quotaErr = new Error(D1_WRITE_QUOTA_ERR);
    const quotaDb = createThrowingD1(quotaErr);
    const secondary = createSiteSettingsDb();

    const env = {
      DB: quotaDb,
      DB_TARGET: secondary.d1,
      TASK_QUEUE: createMockTaskQueue().binding,
    } as unknown as RinEnv;

    const app = new Router<ServerEnv>();
    app.onError(handleAppError);
    app.use("*", async (c, next) => {
      c.set("rawDb", c.env.DB);
      c.set("user", { id: 1, username: "admin", role: "admin" } as never);
      return next();
    });
    app.route("/v1/admin/db-migrator", createDbMigratorRoutes());

    const requests = [
      new Request("https://openrin.example/v1/admin/db-migrator/status?light=1"),
      new Request("https://openrin.example/v1/admin/db-migrator/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sourceBinding: "DB", targetBinding: "DB_TARGET" }),
      }),
      new Request("https://openrin.example/v1/admin/db-migrator/cancel", { method: "POST" }),
      new Request("https://openrin.example/v1/admin/db-migrator/job", { method: "DELETE" }),
    ];

    for (const req of requests) {
      const res = await app.fetch(req, env);
      expect(res.status, `${req.method} ${req.url}`).toBe(503);
      expect(res.headers.get("X-Rin-Degraded")).toBe("d1-write-quota");
      expect(res.headers.get("X-Rin-Skip-D1-Bookmark")).toBe("1");
    }
    // Each route logs once in readMigrationJob and once when degrading to 503.
    expect(warnSpy).toHaveBeenCalledTimes(8);
  });
});
