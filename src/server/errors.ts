import type { SupportedLocale } from "@openrin/contracts/lite";
import type { AssertExactFlatKeys } from "@openrin/i18n";
import { registerServerErrors } from "@openrin/i18n/errors";

const DB_MIGRATOR_ERRORS_EN = {
  "dbMigrator.needTwoDatabases":
    "Two distinct D1 database bindings are required (for example DB and DB_TARGET)",
  "dbMigrator.bindingNotFound": 'D1 database binding "{{name}}" was not found',
  "dbMigrator.sameBinding": "Source and target bindings must be different",
  "dbMigrator.samePhysicalDatabase":
    "Source and target bindings point to the exact same physical D1 database",
  "dbMigrator.targetNotEmpty":
    "Target D1 database is not empty; enable overwriteTarget to replace its contents",
  "dbMigrator.jobAlreadyRunning": "A D1 database migration job is already running",
  "dbMigrator.invalidPayload": "Invalid database migration parameters",
} as const;

export type DbMigratorServerErrorKey = keyof typeof DB_MIGRATOR_ERRORS_EN;

const DB_MIGRATOR_ERRORS_ZH_CN = {
  "dbMigrator.needTwoDatabases": "需要绑定两个不同的 D1 数据库（例如 DB 与 DB_TARGET）才能执行迁移",
  "dbMigrator.bindingNotFound": '未找到 D1 数据库绑定 "{{name}}"',
  "dbMigrator.sameBinding": "源数据库与目标数据库不能选择同一个绑定名",
  "dbMigrator.samePhysicalDatabase": "源绑定与目标绑定指向了同一个物理 D1 数据库，无法原地自迁移",
  "dbMigrator.targetNotEmpty": "目标 D1 数据库非空，如需覆盖迁移请先确认覆盖选项",
  "dbMigrator.jobAlreadyRunning": "当前已有 D1 数据库迁移任务正在执行中",
  "dbMigrator.invalidPayload": "数据库迁移参数无效",
} as const;

const DB_MIGRATOR_ERRORS_ZH_TW = {
  "dbMigrator.needTwoDatabases": "需要綁定兩個不同的 D1 資料庫（例如 DB 與 DB_TARGET）才能執行遷移",
  "dbMigrator.bindingNotFound": '找不到 D1 資料庫綁定 "{{name}}"',
  "dbMigrator.sameBinding": "來源資料庫與目標資料庫不能選擇相同的綁定名稱",
  "dbMigrator.samePhysicalDatabase": "來源綁定與目標綁定指向同一個實體 D1 資料庫，無法進行原地遷移",
  "dbMigrator.targetNotEmpty": "目標 D1 資料庫非空，如需覆寫遷移請先確認覆寫選項",
  "dbMigrator.jobAlreadyRunning": "目前已有 D1 資料庫遷移任務正在執行中",
  "dbMigrator.invalidPayload": "資料庫遷移參數無效",
} as const;

const DB_MIGRATOR_ERRORS_JA = {
  "dbMigrator.needTwoDatabases":
    "移行を実行するには 2 つの異なる D1 データベースバインディング（例: DB と DB_TARGET）が必要です",
  "dbMigrator.bindingNotFound": 'D1 データベースバインディング "{{name}}" が見つかりません',
  "dbMigrator.sameBinding": "移行元と移行先のバインディングは異なる必要があります",
  "dbMigrator.samePhysicalDatabase":
    "移行元と移行先のバインディングが同一の物理 D1 データベースを指しています",
  "dbMigrator.targetNotEmpty":
    "移行先の D1 データベースが空ではありません。上書き移行を行う場合は上書きオプションを有効にしてください",
  "dbMigrator.jobAlreadyRunning": "D1 データベース移行ジョブは既に実行中です",
  "dbMigrator.invalidPayload": "データベース移行パラメータが無効です",
} as const;

type _AssertZhCnErrors = AssertExactFlatKeys<
  typeof DB_MIGRATOR_ERRORS_EN,
  typeof DB_MIGRATOR_ERRORS_ZH_CN
>;
type _AssertZhTwErrors = AssertExactFlatKeys<
  typeof DB_MIGRATOR_ERRORS_EN,
  typeof DB_MIGRATOR_ERRORS_ZH_TW
>;
type _AssertJaErrors = AssertExactFlatKeys<
  typeof DB_MIGRATOR_ERRORS_EN,
  typeof DB_MIGRATOR_ERRORS_JA
>;

export type _DbMigratorServerErrorParityChecked = [
  _AssertZhCnErrors,
  _AssertZhTwErrors,
  _AssertJaErrors,
];

declare module "@openrin/i18n" {
  interface ServerErrorKeyRegistry extends Record<DbMigratorServerErrorKey, true> {}
}

export const DB_MIGRATOR_SERVER_ERRORS: Record<
  SupportedLocale,
  Record<DbMigratorServerErrorKey, string>
> = {
  en: DB_MIGRATOR_ERRORS_EN,
  "zh-CN": DB_MIGRATOR_ERRORS_ZH_CN,
  "zh-TW": DB_MIGRATOR_ERRORS_ZH_TW,
  ja: DB_MIGRATOR_ERRORS_JA,
};

let serverErrorsRegistered = false;

export function registerDbMigratorServerErrors(): void {
  if (serverErrorsRegistered) return;
  for (const [locale, messages] of Object.entries(DB_MIGRATOR_SERVER_ERRORS)) {
    registerServerErrors(locale as SupportedLocale, messages);
  }
  serverErrorsRegistered = true;
}
