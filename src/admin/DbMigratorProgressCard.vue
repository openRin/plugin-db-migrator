<script setup lang="ts">
import { AdminSectionCard } from "@openrin/admin-ui";
import { RinBadge, RinButton, RinCallout, RinProgress, type RinProgressTone } from "@openrin/ui";
import { Square, Trash2 } from "lucide-vue-next";
import { computed } from "vue";
import type { DbMigrationJobDTO } from "../server/types.ts";
import DbMigratorTableList from "./DbMigratorTableList.vue";
import { useDbMigratorI18n } from "./use-db-migrator-i18n.ts";

const props = defineProps<{
  job: DbMigrationJobDTO;
  submitting: boolean;
}>();

const emit = defineEmits<{
  cancel: [];
  clear: [];
}>();

const { t } = useDbMigratorI18n();

const isRunning = computed(() => props.job.status === "running");

const progressPercent = computed(() => {
  if (props.job.status === "completed" || props.job.status === "completed_with_warnings") {
    return 100;
  }
  if (props.job.totalRows <= 0) {
    return props.job.phase === "verifying" ? 90 : 15;
  }
  return Math.min(99, Math.round((props.job.copiedRows / props.job.totalRows) * 100));
});

const phaseLabel = computed(() => {
  const map: Record<string, string> = {
    idle: t("plugin.dbMigrator.phaseIdle"),
    preparing: t("plugin.dbMigrator.phasePreparing"),
    copying: t("plugin.dbMigrator.phaseCopying"),
    verifying: t("plugin.dbMigrator.phaseVerifying"),
    completed: t("plugin.dbMigrator.phaseCompleted"),
    completed_with_warnings: t("plugin.dbMigrator.phaseCompletedWarnings"),
    failed: t("plugin.dbMigrator.phaseFailed"),
    cancelled: t("plugin.dbMigrator.phaseCancelled"),
  };
  return map[props.job.phase] ?? props.job.phase;
});

const phaseBadgeTone = computed<"success" | "warning" | "danger" | "accent" | "muted">(() => {
  const s = props.job.status;
  if (s === "completed") return "success";
  if (s === "completed_with_warnings") return "warning";
  if (s === "failed") return "danger";
  if (s === "running") return "accent";
  return "muted";
});

const progressTone = computed<RinProgressTone>(() => {
  const s = props.job.status;
  if (s === "failed") return "danger";
  if (s === "completed") return "success";
  if (s === "completed_with_warnings") return "warning";
  return "accent";
});
</script>

<template>
  <AdminSectionCard :title="t('plugin.dbMigrator.progressTitle')" :gap="4">
    <template #badges>
      <RinBadge :tone="phaseBadgeTone">{{ phaseLabel }}</RinBadge>
    </template>
    <template #actions>
      <RinButton
        v-if="isRunning"
        type="button"
        variant="danger"
        size="sm"
        :disabled="submitting"
        @click="emit('cancel')"
      >
        <Square :size="13" />
        <span>{{ t("plugin.dbMigrator.cancelMigration") }}</span>
      </RinButton>
      <RinButton
        v-else
        type="button"
        variant="secondary"
        size="sm"
        :disabled="submitting"
        @click="emit('clear')"
      >
        <Trash2 :size="13" />
        <span>{{ t("plugin.dbMigrator.clearHistory") }}</span>
      </RinButton>
    </template>

    <RinProgress
      :spinning="isRunning"
      :indeterminate="isRunning && job.totalRows <= 0"
      :value="progressPercent"
      :tone="progressTone"
      :label="
        t('plugin.dbMigrator.rowsProgress', {
          copied: job.copiedRows,
          total: job.totalRows,
          tables: job.totalTables,
        })
      "
      :hint="`${job.sourceBinding} → ${job.targetBinding}`"
    />

    <RinCallout
      v-if="job.error"
      tone="danger"
      compact
      :title="t('plugin.dbMigrator.phaseFailed')"
      :description="job.error"
    />

    <DbMigratorTableList :tables="job.tables" />
  </AdminSectionCard>
</template>
