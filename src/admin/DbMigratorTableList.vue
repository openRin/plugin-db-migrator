<script setup lang="ts">
import { RinBadge, RinButton, RinColumn, RinRow } from "@openrin/ui";
import { ChevronDown, ChevronRight } from "lucide-vue-next";
import { ref, useId } from "vue";
import type { DbMigrationTableProgress } from "../server/types.ts";
import { useDbMigratorI18n } from "./use-db-migrator-i18n.ts";

defineProps<{
  tables: readonly DbMigrationTableProgress[];
}>();

const { t } = useDbMigratorI18n();
const expanded = ref(false);
const panelId = useId();
</script>

<template>
  <RinColumn :gap="2">
    <RinRow align="center">
      <RinButton
        type="button"
        variant="ghost"
        size="sm"
        :aria-expanded="expanded"
        :aria-controls="expanded ? panelId : undefined"
        @click="expanded = !expanded"
      >
        <component :is="expanded ? ChevronDown : ChevronRight" :size="14" aria-hidden="true" />
        <span>{{ t("plugin.dbMigrator.toggleTables", { count: tables.length }) }}</span>
      </RinButton>
    </RinRow>

    <div v-if="expanded" :id="panelId" class="dbm-table-wrap">
      <table class="dbm-table">
        <thead>
          <tr>
            <th>{{ t("plugin.dbMigrator.colTable") }}</th>
            <th>{{ t("plugin.dbMigrator.colKind") }}</th>
            <th class="num">{{ t("plugin.dbMigrator.colSourceRows") }}</th>
            <th class="num">{{ t("plugin.dbMigrator.colCopiedRows") }}</th>
            <th class="num">{{ t("plugin.dbMigrator.colTargetRows") }}</th>
            <th>{{ t("plugin.dbMigrator.colStatus") }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="tbl in tables" :key="tbl.name">
            <td class="mono">{{ tbl.name }}</td>
            <td>
              <RinBadge v-if="tbl.isVirtualFts" tone="muted">
                {{ t("plugin.dbMigrator.kindFts") }}
              </RinBadge>
              <span v-else class="rin-text" data-size="xs" data-tone="muted">
                {{ t("plugin.dbMigrator.kindTable") }}
              </span>
            </td>
            <td class="num">{{ tbl.sourceRows }}</td>
            <td class="num">{{ tbl.copiedRows }}</td>
            <td class="num">{{ tbl.targetRows === null ? "—" : tbl.targetRows }}</td>
            <td>
              <RinBadge
                :tone="
                  tbl.targetRows === null
                    ? 'muted'
                    : tbl.verified
                      ? 'success'
                      : 'warning'
                "
              >
                {{
                  tbl.targetRows === null
                    ? t("plugin.dbMigrator.statusPending")
                    : tbl.verified
                      ? t("plugin.dbMigrator.statusVerified")
                      : t("plugin.dbMigrator.statusMismatch")
                }}
              </RinBadge>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </RinColumn>
</template>

<style scoped lang="less">
.dbm-table-wrap {
  width: 100%;
  overflow-x: auto;
  border: 1px solid var(--rin-border);
  border-radius: var(--rin-radius-md);
}

.dbm-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 0.75rem;

  th,
  td {
    padding: 0.5rem 0.625rem;
    text-align: left;
    border-bottom: 1px solid var(--rin-border);
  }

  th {
    font-weight: 600;
    color: var(--rin-text-muted);
    background: var(--rin-surface-muted);
  }

  tbody tr:hover td {
    background: var(--rin-surface-muted);
  }

  tr:last-child td {
    border-bottom: none;
  }

  .num {
    text-align: right;
    font-variant-numeric: tabular-nums;
  }

  .mono {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  }
}
</style>
