import { defineAdminPlugin } from "@openrin/plugin-kernel/admin";
import { Database } from "lucide-vue-next";
import { DB_MIGRATOR_MESSAGES } from "./admin/i18n.ts";
import { setDbMigratorLocaleSource } from "./admin/use-db-migrator-i18n.ts";

function flattenMessages(
  obj: Record<string, unknown>,
  prefix = "",
  out: Record<string, string> = {},
): Record<string, string> {
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (typeof v === "string") {
      out[key] = v;
    } else if (v && typeof v === "object" && !Array.isArray(v)) {
      flattenMessages(v as Record<string, unknown>, key, out);
    }
  }
  return out;
}

export const dbMigratorAdminPlugin = defineAdminPlugin({
  id: "db-migrator",
  inject: ["admin"],
  apply(ctx) {
    const admin = ctx.require("admin");
    setDbMigratorLocaleSource(admin.locale);
    for (const [locale, messages] of Object.entries(DB_MIGRATOR_MESSAGES)) {
      ctx.onDispose(
        admin.addMessages(locale, flattenMessages(messages as Record<string, unknown>)),
      );
    }
    ctx.onDispose(
      admin.addRoute({
        path: "/db-migrator",
        name: "db-migrator",
        component: () => import("./admin/DbMigratorPage.vue"),
        meta: { titleKey: "plugin.dbMigrator.nav", skeleton: "form" },
      }),
    );
    ctx.onDispose(
      admin.addNavItem({
        id: "db-migrator",
        labelKey: "plugin.dbMigrator.nav",
        to: "/db-migrator",
        icon: Database,
        section: "system",
        order: 35,
      }),
    );
  },
});

export default dbMigratorAdminPlugin;
