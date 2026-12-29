import { dbMigratorEn } from "../i18n/dictionaries/en.ts";
import { dbMigratorJa } from "../i18n/dictionaries/ja.ts";
import { dbMigratorZhCN } from "../i18n/dictionaries/zh-CN.ts";
import { dbMigratorZhTW } from "../i18n/dictionaries/zh-TW.ts";

export type DbMigratorShortKey = keyof typeof dbMigratorEn.plugin.dbMigrator;
export type DbMigratorFullKey = `plugin.dbMigrator.${DbMigratorShortKey}`;
export type DbMigratorI18nKey = DbMigratorShortKey | DbMigratorFullKey;

type ExactKeyParity<Ref extends Record<string, string>, Target extends Record<string, string>> = [
  Exclude<keyof Ref, keyof Target>,
  Exclude<keyof Target, keyof Ref>,
] extends [never, never]
  ? true
  : {
      readonly missing: Exclude<keyof Ref, keyof Target>;
      readonly extra: Exclude<keyof Target, keyof Ref>;
    };

type AssertTrue<T extends true> = T;

type _AssertZhCnParity = AssertTrue<
  ExactKeyParity<typeof dbMigratorEn.plugin.dbMigrator, typeof dbMigratorZhCN.plugin.dbMigrator>
>;
type _AssertZhTwParity = AssertTrue<
  ExactKeyParity<typeof dbMigratorEn.plugin.dbMigrator, typeof dbMigratorZhTW.plugin.dbMigrator>
>;
type _AssertJaParity = AssertTrue<
  ExactKeyParity<typeof dbMigratorEn.plugin.dbMigrator, typeof dbMigratorJa.plugin.dbMigrator>
>;

export const DB_MIGRATOR_MESSAGES = {
  "zh-CN": dbMigratorZhCN,
  "zh-TW": dbMigratorZhTW,
  en: dbMigratorEn,
  ja: dbMigratorJa,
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
