<script setup lang="ts">
import { OfficeBuilding, Plus, PriceTag, User } from "@element-plus/icons-vue";
import ConsoleEmptyState from "../../../components/ConsoleEmptyState.vue";
import type { TagManagementTreeRow } from "../../../composables/console-tag-management-controller";
import {
  tagManagementTagName,
  tagManagementText,
  tagManagementTreeTypeName,
} from "../../../i18n/tag-management";

withDefaults(defineProps<{
  treeRows?: TagManagementTreeRow[];
  selectedTagId?: string;
}>(), {
  treeRows: () => [],
  selectedTagId: "",
});

const emit = defineEmits<{
  select: [tagId: string];
  create: [];
}>();

function selectTag(event: Event) {
  if (event.target instanceof HTMLSelectElement) emit("select", event.target.value);
}

const tagIcon = (kind: string) => kind === "role"
  ? User
  : kind === "organization" || kind === "group"
    ? OfficeBuilding
    : PriceTag;
</script>

<template>
  <aside class="tag-tree-panel">
    <div class="tree-bar">
      <label v-if="treeRows.length" class="tag-picker choice-field">
        <span>{{ tagManagementText("标签树", "Tag Tree") }}</span>
        <select :value="selectedTagId" @change="selectTag">
          <option v-if="!selectedTagId" value="" disabled>{{ tagManagementText("新建标签", "New Tag") }}</option>
          <option v-for="row in treeRows" :key="row.tag.tagId" :value="row.tag.tagId">
            {{ "– ".repeat(row.depth) }}{{ tagManagementTagName(row.tag.tagId, row.tag.label) }} · {{ row.tag.tagId }}
          </option>
        </select>
      </label>
      <div class="tree-heading">
        <div>
          <h3>{{ tagManagementText("标签树", "Tag Tree") }}</h3>
          <p>{{ treeRows.length }} {{ tagManagementText("个节点", "nodes") }}</p>
        </div>
      </div>
      <button
        type="button"
        class="tag-create"
        :title="tagManagementText('新建标签', 'New Tag')"
        :aria-label="tagManagementText('新建标签', 'New Tag')"
        @click="emit('create')"
      >
        <Plus aria-hidden="true" />
      </button>
    </div>
    <div class="tag-tree-list">
      <template v-for="row in treeRows" :key="row.tag.tagId">
        <button
          class="tag-tree-row"
          :aria-pressed="row.tag.tagId === selectedTagId"
          :class="{ active: row.tag.tagId === selectedTagId, archived: row.tag.status === 'archived' }"
          type="button"
          :style="{ paddingLeft: `${12 + row.depth * 18}px` }"
          @click="emit('select', row.tag.tagId)"
        >
          <span class="tag-tree-row-main">
            <strong>
              <component :is="tagIcon(row.tag.kind)" class="tag-tree-title-icon" aria-hidden="true" />
              <span>{{ tagManagementTagName(row.tag.tagId, row.tag.label) }}</span>
            </strong>
            <small>{{ row.tag.tagId }}</small>
          </span>
          <span class="tag-pill">{{ tagManagementTreeTypeName(row.tag.kind) }}</span>
        </button>
        <div v-if="row.tag.tagId === 'role:viewer'" class="tag-tree-section-divider" role="separator" />
      </template>
      <ConsoleEmptyState v-if="!treeRows.length" compact :title="tagManagementText('暂无标签', 'No Tags')" />
    </div>
  </aside>
</template>

<style scoped>
.tag-tree-panel {
  min-width: 0;
  padding-inline-end: var(--space-4);
  border-inline-end: 1px solid var(--console-rule);
}

.tag-tree-list {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}

.tag-tree-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: var(--space-2);
  align-items: center;
  width: 100%;
  min-height: 44px;
  padding: var(--space-2);
  border: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-primary);
  text-align: left;
  cursor: pointer;
}

.tag-tree-row:hover {
  background: var(--console-hover);
}

.tag-tree-row.active {
  background: var(--console-selected);
  box-shadow: inset 2px 0 var(--brand);
}

.tag-tree-row.archived {
  color: var(--console-ink-secondary);
}

.tag-tree-section-divider {
  margin: var(--space-2) 0;
  border-top: 1px solid var(--console-rule);
}

.tag-tree-row-main {
  min-width: 0;
}

.tag-tree-row-main strong,
.tag-tree-row-main small {
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tag-tree-row-main strong {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}

.tag-tree-title-icon {
  width: 16px;
  height: 16px;
  flex: 0 0 auto;
  color: var(--console-ink-secondary);
}

.tag-tree-row-main small {
  color: var(--console-ink-secondary);
  font-size: var(--text-md);
}

.tag-pill {
  border: 1px solid var(--console-rule);
  border-radius: var(--radius-sm);
  padding: var(--space-0-5) var(--space-1-5);
  color: var(--console-ink-secondary);
  font-size: var(--text-md);
}

.tree-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  margin-bottom: var(--space-3);
}
.tree-heading p {
  font-size: var(--text-md);
  color: var(--text-muted);
}
.tag-create {
  width: var(--space-10);
  height: var(--space-10);
  flex: none;
  display: grid;
  place-items: center;
  background: transparent;
  color: var(--brand);
  border: 0;
  border-radius: var(--radius-sm);
  cursor: pointer;
}
.tag-create svg { width: 20px; height: 20px; fill: currentColor; stroke: none; }
.tag-create:hover { background: var(--console-hover); }
.tag-picker { display: none; }

@container tags (max-width: 820px) {
  .tag-tree-panel { border: 0; padding: 0; }
  .tree-bar { margin-bottom: 0; }
  .tag-tree-panel:has(.tag-picker) :is(.tree-heading, .tag-tree-list) { display: none; }
  .tag-picker {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: var(--space-3);
    white-space: nowrap;
  }
  .tag-picker select {
    flex: 1;
    min-width: 0;
    height: 38px;
    border: 1px solid var(--console-rule);
    background: var(--console-frame);
    color: var(--text-primary);
    font: inherit;
    border-radius: var(--radius-md);
    padding-inline: var(--space-2);
    text-overflow: ellipsis;
  }
}
</style>
