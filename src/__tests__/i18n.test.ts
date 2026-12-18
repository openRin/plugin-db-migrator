import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ref } from "vue";
import { DB_MIGRATOR_MESSAGES, type DbMigratorLocaleCode } from "../admin/i18n.ts";
import { setDbMigratorLocaleSource, useDbMigratorI18n } from "../admin/use-db-migrator-i18n.ts";
import { DB_MIGRATOR_SERVER_ERRORS } from "../server/errors.ts";

describe("db-migrator admin & server i18n", () => {
  const locales = Object.keys(DB_MIGRATOR_MESSAGES) as DbMigratorLocaleCode[];
  const enKeys = Object.keys(DB_MIGRATOR_MESSAGES.en.plugin.dbMigrator).sort();

  test("all 4 admin locales have exact key parity with en and non-empty strings", () => {
    expect(locales.sort()).toEqual(["en", "ja", "zh-CN", "zh-TW"]);
    for (const loc of locales) {
      const dict = DB_MIGRATOR_MESSAGES[loc].plugin.dbMigrator as Record<string, string>;
      expect(Object.keys(dict).sort()).toEqual(enKeys);
      for (const [k, v] of Object.entries(dict)) {
        expect(typeof v).toBe("string");
        expect(v.trim().length, `${loc}.${k} should be non-empty`).toBeGreaterThan(0);
      }
    }
  });

  test("all 4 server error locales have exact key parity with en and non-empty strings", () => {
    const errLocales = Object.keys(DB_MIGRATOR_SERVER_ERRORS).sort();
    expect(errLocales).toEqual(["en", "ja", "zh-CN", "zh-TW"]);
    const errKeys = Object.keys(DB_MIGRATOR_SERVER_ERRORS.en).sort();
    expect(errKeys).toHaveLength(7);
    for (const loc of errLocales) {
      const dict = DB_MIGRATOR_SERVER_ERRORS[loc as DbMigratorLocaleCode] as Record<string, string>;
      expect(Object.keys(dict).sort()).toEqual(errKeys);
      for (const [k, v] of Object.entries(dict)) {
        expect(v.trim().length, `server.${loc}.${k} should be non-empty`).toBeGreaterThan(0);
      }
    }
  });

  test("every t() key literal in admin Vue and composable files exists in en dictionary", () => {
    const adminDir = join(import.meta.dir, "..", "admin");
    const files = readdirSync(adminDir).filter(
      (f) => f.endsWith(".vue") || f === "use-db-migrator.ts",
    );
    expect(files.length).toBeGreaterThan(0);
    const keySet = new Set(enKeys);
    for (const file of files) {
      const src = readFileSync(join(adminDir, file), "utf8");
      for (const match of src.matchAll(/\bt\(\s*(['"])([^'"]+)\1/g)) {
        const rawKey = match[2]!;
        const shortKey = rawKey.startsWith("plugin.dbMigrator.")
          ? rawKey.slice("plugin.dbMigrator.".length)
          : rawKey;
        expect(keySet.has(shortKey), `${file}: unknown i18n key "${rawKey}"`).toBe(true);
      }
    }
  });

  test("useDbMigratorI18n resolves locales, supports prefixed keys, and interpolates params", () => {
    const loc = ref("zh-CN");
    setDbMigratorLocaleSource(loc);
    const { locale, t } = useDbMigratorI18n();

    expect(locale.value).toBe("zh-CN");
    expect(t("nav")).toBe("数据库迁移");
    expect(t("plugin.dbMigrator.nav")).toBe("数据库迁移");
    expect(t("bindingMeta", { tables: 5, rows: 120 })).toBe("5 张表 · 约 120 行数据");

    loc.value = "zh-HK";
    expect(locale.value).toBe("zh-TW");
    expect(t("nav")).toBe("資料庫遷移");

    loc.value = "ja-JP";
    expect(locale.value).toBe("ja");
    expect(t("nav")).toBe("DB 移行");

    loc.value = "fr-FR";
    expect(locale.value).toBe("en");
    expect(t("rowsProgress", { copied: 10, total: 20, tables: 3 })).toBe(
      "10 / 20 rows copied across 3 tables",
    );

    if (false as boolean) {
      // @ts-expect-error unknown key must be rejected
      t("nonExistentKey");
    }
  });
});
