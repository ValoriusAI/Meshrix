<script setup lang="ts">
import { computed, ref } from 'vue';
import { consoleMessages, currentConsoleLocale } from '../i18n/console';
import ConsoleEmptyState from './ConsoleEmptyState.vue';
import type { OperationPermissionScope } from '../lib/types';

const props = defineProps<{
  modelValue: string[];
  scopes: OperationPermissionScope[];
  disabled?: boolean;
  compact?: boolean;
}>();

const emit = defineEmits<{
  (e: 'update:modelValue', value: string[]): void;
}>();

const msg = computed(() => consoleMessages[currentConsoleLocale.value].scopePicker);
const query = ref("");
const searchEnabled = computed(() => props.scopes.length > 5);
const filter = computed(() => searchEnabled.value ? query.value.trim().toLowerCase() : "");
const groups = computed(() => {
  const result = new Map<string, OperationPermissionScope[]>();
  for (const scope of props.scopes) {
    if (filter.value && ![scope.id, scope.label, scope.description].join(" ").toLowerCase().includes(filter.value)) continue;
    const category = scope.id.split(":")[0] || "其它";
    const group = result.get(category);
    if (group) group.push(scope);
    else result.set(category, [scope]);
  }
  return [...result.entries()].sort(([left], [right]) => left.localeCompare(right));
});

const categoryLabels: Record<string, string> = {
  agent: '智能体 (Agent)',
  context: '上下文 (Context)',
  gateway: '服务网关 (Gateway)',
  storage: '存储 (Storage)',
  tool: '工具 (Tool)',
  workspace: '工作空间 (Workspace)',
  system: '系统 (System)',
  jobs: '任务 (Jobs)',
};

const getCategoryLabel = (key: string) => categoryLabels[key] || key.charAt(0).toUpperCase() + key.slice(1);

const isCategoryAllSelected = (categoryScopes: OperationPermissionScope[]) => {
  return categoryScopes.every((scope) => props.modelValue.includes(scope.id));
};

const toggleCategory = (categoryScopes: OperationPermissionScope[]) => {
  if (props.disabled || filter.value) return;
  const allSelected = isCategoryAllSelected(categoryScopes);
  const ids = categoryScopes.map((s) => s.id);

  let newValue = [...props.modelValue];
  if (allSelected) {
    // Remove all
    newValue = newValue.filter((id) => !ids.includes(id));
  } else {
    // Add all missing
    for (const id of ids) {
      if (!newValue.includes(id)) {
        newValue.push(id);
      }
    }
  }
  emit('update:modelValue', newValue);
};

const toggleScope = (scopeId: string) => {
  if (props.disabled) return;
  let newValue = [...props.modelValue];
  if (newValue.includes(scopeId)) {
    newValue = newValue.filter((id) => id !== scopeId);
  } else {
    newValue.push(scopeId);
  }
  emit('update:modelValue', newValue);
};
</script>

<template>
  <div class="scope-selector">
    <input
      v-if="searchEnabled"
      v-model="query"
      type="search"
      :aria-label="msg.search"
      :placeholder="msg.search"
      @keydown.enter.prevent
      @keydown.esc="query = ''"
    />
    <ConsoleEmptyState v-if="filter && !groups.length" compact :title="msg.noMatches" />
    <section
      v-for="[category, categoryScopes] in groups"
      :key="category"
      class="scope-group"
    >
      <div class="scope-group-header">
        <span class="scope-group-title">{{ getCategoryLabel(category) }}</span>
        <button
          v-if="!filter && categoryScopes.length > 1"
          class="scope-group-toggle"
          type="button"
          :disabled="disabled"
          @click="toggleCategory(categoryScopes)"
        >
          {{ isCategoryAllSelected(categoryScopes) ? '取消全选' : '一键全选' }}
        </button>
      </div>

      <div class="scope-grid" :class="{ 'compact-scope-grid': compact }">
        <button
          v-for="scope in categoryScopes"
          :key="scope.id"
          class="scope-chip"
          :aria-pressed="modelValue.includes(scope.id)"
          :class="{ active: modelValue.includes(scope.id) }"
          type="button"
          :disabled="disabled"
          @click="toggleScope(scope.id)"
        >
          <strong>{{ scope.label }}</strong>
          <span v-if="!compact">{{ scope.description }}</span>
          <span v-else>{{ scope.id }}</span>
        </button>
      </div>
    </section>
  </div>
</template>

<style scoped>
.scope-selector {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  container: scopes / inline-size;
}

.scope-selector input[type="search"] {
  width: min(100%, 360px);
  height: 38px;
}

.scope-group {
  display: grid;
  gap: var(--space-1);
}

.scope-group + .scope-group {
  padding-top: var(--space-1);
}

.scope-group-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
}

.scope-group-title {
  font-size: var(--text-lg);
  font-weight: var(--font-semibold);
  color: var(--text-primary);
}

.scope-group-toggle {
  min-height: 32px;
  padding: 0 var(--space-2-5);
  border: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--brand);
  font-size: var(--text-md);
  font-weight: var(--font-medium);
  cursor: pointer;
  transition:
    background var(--dur-fast) var(--ease-std),
    border-color var(--dur-fast) var(--ease-std),
    color var(--dur-fast) var(--ease-std);
}

.scope-group-toggle:hover {
  background: var(--console-frame);
  text-decoration: underline;
  color: var(--text-primary);
}

.scope-group-toggle:disabled {
  opacity: 0.42;
  cursor: not-allowed;
}
@container scopes (min-width: 680px) {
  .scope-group {
    grid-template-columns: minmax(145px, 19%) minmax(0, 1fr);
    align-items: start;
    gap: var(--space-3);
  }
  .scope-group-header {
    flex-direction: column;
    align-items: flex-start;
    gap: var(--space-1);
    padding-top: var(--space-2);
    overflow-wrap: anywhere;
  }
  .scope-group-toggle { padding-inline: 0; }
}
</style>
