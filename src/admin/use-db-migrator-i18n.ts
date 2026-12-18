import { computed, ref } from "vue";
import {
  DB_MIGRATOR_MESSAGES,
  type DbMigratorI18nKey,
  type DbMigratorLocaleCode,
  type DbMigratorShortKey,
} from "./i18n.ts";

const fallbackLocale = ref<string>("en");
let externalLocale: { readonly value: string } | null = null;

export function setDbMigratorLocaleSource(locale: { readonly value: string }): void {
  externalLocale = locale;
}

function resolveLocaleCode(raw: string): DbMigratorLocaleCode {
  if (raw in DB_MIGRATOR_MESSAGES) return raw as DbMigratorLocaleCode;
  if (raw.startsWith("zh-TW") || raw.startsWith("zh-HK")) return "zh-TW";
  if (raw.startsWith("zh")) return "zh-CN";
  if (raw.startsWith("ja")) return "ja";
  return "en";
}

export function useDbMigratorI18n() {
  const locale = computed(() => resolveLocaleCode(externalLocale?.value ?? fallbackLocale.value));

  function t(key: DbMigratorI18nKey, params?: Record<string, string | number>): string {
    const dict = DB_MIGRATOR_MESSAGES[locale.value].plugin.dbMigrator;
    const shortKey = (
      key.startsWith("plugin.dbMigrator.") ? key.slice("plugin.dbMigrator.".length) : key
    ) as DbMigratorShortKey;
    let text: string = dict[shortKey] ?? DB_MIGRATOR_MESSAGES.en.plugin.dbMigrator[shortKey];
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        text = text.replaceAll(`{{${k}}}`, String(v));
      }
    }
    return text;
  }

  return { locale, t };
}
