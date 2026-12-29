<script setup lang="ts">
import { AdminSectionCard, AdminSkeleton } from "@openrin/admin-ui";
import {
  RinBadge,
  RinButton,
  RinCallout,
  RinCheckbox,
  RinCode,
  RinColumn,
  RinDialog,
  RinGrid,
  RinRow,
  RinSelect,
} from "@openrin/ui";
import { Database, Info, Play, RefreshCw } from "lucide-vue-next";
import { ref } from "vue";
import DbMigratorProgressCard from "./DbMigratorProgressCard.vue";
import { useDbMigrator } from "./use-db-migrator.ts";

const cutoverOpen = ref(false);

const {
  t,
  loading,
  refreshing,
  submitting,
  status,
  sourceBinding,
  targetBinding,
  overwriteTarget,
  bindings,
  job,
  hasTwoBindings,
  isRunning,
  sourceOptions,
  targetOptions,
  loadStatus,
  handleStartClick,
  handleCancel,
  handleClear,
} = useDbMigrator();
</script>

<template>
  <div>
    <AdminSkeleton v-if="loading" variant="form" />
    <RinColumn v-else-if="status" :gap="6">
      <AdminSectionCard
        :title="t('plugin.dbMigrator.bindingsTitle')"
        :description="t('plugin.dbMigrator.subtitle')"
        :gap="4"
      >
        <template #icon><Database :size="16" /></template>
        <template #badges>
          <RinBadge :tone="hasTwoBindings ? 'success' : 'warning'">
            {{ t("plugin.dbMigrator.detectedDbs", { count: bindings.length }) }}
          </RinBadge>
          <RinBadge :tone="status.queueBound ? 'success' : 'danger'">
            {{ status.queueBound ? t("plugin.dbMigrator.queueReady") : t("plugin.dbMigrator.queueMissing") }}
          </RinBadge>
        </template>
        <template #actions>
          <RinButton
            type="button"
            :variant="job?.status === 'completed' ? 'secondary' : 'ghost'"
            size="sm"
            aria-haspopup="dialog"
            @click="cutoverOpen = true"
          >
            <Info :size="14" />
            <span>{{ t("plugin.dbMigrator.cutoverTitle") }}</span>
          </RinButton>
          <RinButton
            type="button"
            variant="secondary"
            size="sm"
            :disabled="loading || refreshing"
            :loading="refreshing && !loading"
            @click="loadStatus()"
          >
            <RefreshCw v-if="!(refreshing && !loading)" :size="14" />
            <span>{{ t("plugin.dbMigrator.refresh") }}</span>
          </RinButton>
        </template>

        <div class="admin-divider-list dbm-binding-list">
          <div v-for="b in bindings" :key="b.bindingName" class="admin-list-row dbm-binding-row">
            <RinRow align="center" :gap="2" wrap>
              <RinCode :code="b.bindingName" variant="chip" />
              <RinBadge v-if="b.isPrimary" tone="accent">
                {{ t("plugin.dbMigrator.primaryBadge") }}
              </RinBadge>
              <span v-else class="rin-text" data-size="xs" data-tone="muted">
                {{ t("plugin.dbMigrator.secondaryBadge") }}
              </span>
            </RinRow>
            <span class="rin-text dbm-num" data-size="xs" data-tone="muted">
              {{ t("plugin.dbMigrator.bindingMeta", { tables: b.tableCount, rows: b.totalRows }) }}
            </span>
          </div>
        </div>

        <RinCallout
          v-if="!hasTwoBindings"
          tone="warning"
          compact
          :title="t('plugin.dbMigrator.needTwoTitle')"
          :description="t('plugin.dbMigrator.needTwoDesc')"
        >
          <RinCode
            code="bun x wrangler d1 create rin-apac --location apac"
            variant="row"
            copyable
            :copy-label="t('plugin.dbMigrator.copy')"
            :copied-label="t('plugin.dbMigrator.copied')"
          />
        </RinCallout>

        <template v-else>
          <RinGrid :cols="2" :gap="3">
            <RinSelect
              :label="t('plugin.dbMigrator.sourceLabel')"
              :model-value="sourceBinding"
              :options="sourceOptions"
              :disabled="isRunning || submitting"
              @update:model-value="sourceBinding = String($event)"
            />
            <RinSelect
              :label="t('plugin.dbMigrator.targetLabel')"
              :model-value="targetBinding"
              :options="targetOptions"
              :disabled="isRunning || submitting"
              @update:model-value="targetBinding = String($event)"
            />
          </RinGrid>

          <RinRow :gap="3" align="center" justify="between" wrap>
            <RinCheckbox
              id="dbm-overwrite"
              v-model="overwriteTarget"
              :label="t('plugin.dbMigrator.overwriteLabel')"
              :disabled="isRunning || submitting"
            />
            <RinButton
              type="button"
              variant="primary"
              size="sm"
              :disabled="!status.queueBound || isRunning || submitting || !targetBinding"
              :loading="submitting"
              @click="handleStartClick"
            >
              <Play v-if="!submitting" :size="14" />
              <span>{{ t("plugin.dbMigrator.startMigration") }}</span>
            </RinButton>
          </RinRow>
        </template>
      </AdminSectionCard>

      <DbMigratorProgressCard
        v-if="job"
        :job="job"
        :submitting="submitting"
        @cancel="handleCancel"
        @clear="handleClear"
      />
    </RinColumn>

    <RinDialog
      :open="cutoverOpen"
      :title="t('plugin.dbMigrator.cutoverTitle')"
      size="sm"
      @update:open="cutoverOpen = $event"
    >
      <RinCallout
        :tone="job?.status === 'completed' ? 'success' : 'neutral'"
        compact
        :description="t('plugin.dbMigrator.cutoverDesc')"
      />
    </RinDialog>
  </div>
</template>

<style scoped lang="less">
.dbm-binding-list {
  border: 1px solid var(--rin-border);
  border-radius: var(--rin-radius-md);
  background: var(--rin-surface-muted);
  padding-inline: 0.75rem;
}

.dbm-binding-row {
  padding-block: 0.625rem;
}

.dbm-num {
  font-variant-numeric: tabular-nums;
}
</style>
