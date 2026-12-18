import { DB_MIGRATOR_EN } from "./locales/en.ts";
import { DB_MIGRATOR_JA } from "./locales/ja.ts";
import { DB_MIGRATOR_ZH_CN } from "./locales/zh-cn.ts";
import { DB_MIGRATOR_ZH_TW } from "./locales/zh-tw.ts";

export type DbMigratorShortKey = keyof typeof DB_MIGRATOR_EN;
export type DbMigratorFullKey = `plugin.dbMigrator.${DbMigratorShortKey}`;
export type DbMigratorI18nKey = DbMigratorShortKey | DbMigratorFullKey;

type ExactKeyParity<
  Ref extends Record<string, string>,
  Target extends Record<string, string>,
> = [Exclude<keyof Ref, keyof Target>, Exclude<keyof Target, keyof Ref>] extends [never, never]
  ? true
  : {
      readonly missing: Exclude<keyof Ref, keyof Target>;
      readonly extra: Exclude<keyof Target, keyof Ref>;
    };

type AssertTrue<T extends true> = T;

type _AssertZhCnParity = AssertTrue<
  ExactKeyParity<typeof DB_MIGRATOR_EN, typeof DB_MIGRATOR_ZH_CN>
>;
type _AssertZhTwParity = AssertTrue<
  ExactKeyParity<typeof DB_MIGRATOR_EN, typeof DB_MIGRATOR_ZH_TW>
>;
type _AssertJaParity = AssertTrue<ExactKeyParity<typeof DB_MIGRATOR_EN, typeof DB_MIGRATOR_JA>>;

export const DB_MIGRATOR_MESSAGES = {
  "zh-CN": { plugin: { dbMigrator: DB_MIGRATOR_ZH_CN } },
  "zh-TW": { plugin: { dbMigrator: DB_MIGRATOR_ZH_TW } },
  en: { plugin: { dbMigrator: DB_MIGRATOR_EN } },
  ja: { plugin: { dbMigrator: DB_MIGRATOR_JA } },
} as const satisfies Record<
  "zh-CN" | "zh-TW" | "en" | "ja",
  { readonly plugin: { readonly dbMigrator: Record<DbMigratorShortKey, string> } }
>;

export type DbMigratorLocaleCode = keyof typeof DB_MIGRATOR_MESSAGES;

// Keep parity assertion types referenced under strict unused-local checks.
export type _DbMigratorI18nParityChecked = [_AssertZhCnParity, _AssertZhTwParity, _AssertJaParity];

declare module "@openrin/i18n" {
  interface I18nKeyRegistry extends Record<DbMigratorFullKey, true> {}
}

declare module "@openrin/plugin-kernel/admin" {
  interface AdminI18nKeyRegistry extends Record<DbMigratorFullKey, true> {}
}
