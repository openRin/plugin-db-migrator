import { defineServerPlugin } from "@openrin/plugin-kernel/server";
import type { RinEnv } from "@openrin/server";
import {
  handleCopyChunkTask,
  handlePrepareTask,
  handleVerifyTask,
  isD1ReadOnlyOrQuotaError,
} from "./server/engine.ts";
import { registerDbMigratorServerErrors } from "./server/errors.ts";
import { TASK_COPY_CHUNK, TASK_PREPARE, TASK_VERIFY } from "./server/types.ts";

registerDbMigratorServerErrors();

async function runQueueTask(taskName: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    if (isD1ReadOnlyOrQuotaError(err)) {
      console.warn(
        `[db-migrator] ${taskName} aborted due to D1 read-only/quota error; acking without retry:`,
        err,
      );
      return;
    }
    throw err;
  }
}

export const dbMigratorServerPlugin = defineServerPlugin({
  id: "db-migrator",
  name: "Database Migrator",
  description: "Migrate schema and data between two bound D1 databases via Cloudflare Queue",
  defaultEnabled: true,
  inject: { required: ["router"], optional: ["queue"] },
  apply(ctx) {
    registerDbMigratorServerErrors();

    const router = ctx.require("router");
    ctx.onDispose(
      router.lazy("/v1/admin/db-migrator", () =>
        import("./server/routes.ts").then((m) => m.createDbMigratorRoutes()),
      ),
    );

    ctx.inject(["queue"], (qPluginCtx) => {
      const queue = qPluginCtx.require("queue");
      qPluginCtx.onDispose(
        queue.register(TASK_PREPARE, async (data, qCtx) => {
          await runQueueTask(TASK_PREPARE, () =>
            handlePrepareTask(qCtx.env as unknown as RinEnv, data, qCtx.isFinalAttempt),
          );
        }),
      );
      qPluginCtx.onDispose(
        queue.register(TASK_COPY_CHUNK, async (data, qCtx) => {
          await runQueueTask(TASK_COPY_CHUNK, () =>
            handleCopyChunkTask(qCtx.env as unknown as RinEnv, data, qCtx.isFinalAttempt),
          );
        }),
      );
      qPluginCtx.onDispose(
        queue.register(TASK_VERIFY, async (data, qCtx) => {
          await runQueueTask(TASK_VERIFY, () =>
            handleVerifyTask(qCtx.env as unknown as RinEnv, data, qCtx.isFinalAttempt),
          );
        }),
      );
    });
  },
});

export default dbMigratorServerPlugin;
