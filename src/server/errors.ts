import type { SupportedLocale } from "@openrin/contracts/lite";
import type { AssertExactFlatKeys } from "@openrin/i18n";
import { registerServerErrors } from "@openrin/i18n/errors";
import { dbMigratorErrorsEn } from "../i18n/errors/en.ts";
import { dbMigratorErrorsJa } from "../i18n/errors/ja.ts";
import { dbMigratorErrorsZhCN } from "../i18n/errors/zh-CN.ts";
import { dbMigratorErrorsZhTW } from "../i18n/errors/zh-TW.ts";

export type DbMigratorServerErrorKey = keyof typeof dbMigratorErrorsEn;

type _AssertZhCnErrors = AssertExactFlatKeys<
  typeof dbMigratorErrorsEn,
  typeof dbMigratorErrorsZhCN
>;
type _AssertZhTwErrors = AssertExactFlatKeys<
  typeof dbMigratorErrorsEn,
  typeof dbMigratorErrorsZhTW
>;
type _AssertJaErrors = AssertExactFlatKeys<typeof dbMigratorErrorsEn, typeof dbMigratorErrorsJa>;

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
  en: dbMigratorErrorsEn,
  "zh-CN": dbMigratorErrorsZhCN,
  "zh-TW": dbMigratorErrorsZhTW,
  ja: dbMigratorErrorsJa,
};

let serverErrorsRegistered = false;

export function registerDbMigratorServerErrors(): void {
  if (serverErrorsRegistered) return;
  for (const [locale, messages] of Object.entries(DB_MIGRATOR_SERVER_ERRORS)) {
    registerServerErrors(locale as SupportedLocale, messages);
  }
  serverErrorsRegistered = true;
}
