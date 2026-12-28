<script setup lang="ts">
import { computed } from "vue";
import { consoleMessages, currentConsoleLocale } from "../../../i18n/console";
import {
  scopeLabel,
  toolRiskLabel,
  toolStatusLabel,
  toolsetLabel,
} from "../../../composables/console-tool-display-utils";
import type {
  OperationPermissionScope,
  OperationPermissionTool,
  OperationPermissionToolGroup,
  OperationPermissionToolset,
} from "../../../lib/operation-permission-client";
import ConsoleEmptyState from "../../../components/ConsoleEmptyState.vue";

const props = withDefaults(
  defineProps<{
    toolset?: OperationPermissionToolGroup | null;
    tools?: OperationPermissionTool[];
    selectedToolId?: string;
    toolsets?: OperationPermissionToolset[];
    toolScopes?: OperationPermissionScope[];
    groupsCount?: number;
  }>(),
  {
    toolset: null,
    tools: () => [],
    selectedToolId: "",
    toolsets: () => [],
    toolScopes: () => [],
    groupsCount: 0,
  },
);

function renderScopeLabel(scopeId: string) {
  return scopeLabel(scopeId, props.toolScopes);
}

function renderToolsetLabel(toolsetId: string) {
  return toolsetLabel(toolsetId, props.toolsets);
}
const msg = computed(() => consoleMessages[currentConsoleLocale.value].toolCatalog);
</script>

<template>
  <div v-if="toolset" class="tool-list-table">
    <div class="catalog-columns catalog-heading" aria-hidden="true">
      <span>{{ msg.tools }}</span>
      <span class="catalog-scope">{{ msg.scope }}</span>
      <span>{{ msg.risk }}</span>
      <span>{{ msg.state }}</span>
    </div>
    <details
      v-for="tool in tools"
      :key="tool.id"
      class="catalog-entry"
      :data-active="selectedToolId === tool.id"
      :data-tool-id="tool.id"
    >
      <summary class="catalog-columns">
        <span class="catalog-name">
          <strong>{{ tool.label }}</strong>
        </span>
        <span class="catalog-scope">{{ tool.requiredScopes.map(renderScopeLabel).join(", ") || msg.missing }}</span>
        <span>{{ toolRiskLabel(tool.risk) }}</span>
        <span class="catalog-status" :data-status="tool.status">{{ toolStatusLabel(tool.status) }}</span>
      </summary>
      <dl class="catalog-fields">
        <div><dt>ID</dt><dd>{{ tool.id }}</dd></div>
        <div><dt>{{ msg.source }}</dt><dd>{{ tool.source || msg.missing }}</dd></div>
        <div><dt>{{ msg.operation }}</dt><dd>{{ tool.operationId || msg.noMapping }}</dd></div>
        <div><dt>{{ msg.groups }}</dt><dd>{{ tool.toolsets.map(renderToolsetLabel).join(", ") || msg.missing }}</dd></div>
        <div><dt>{{ msg.scope }}</dt><dd>{{ tool.requiredScopes.map(renderScopeLabel).join(", ") || msg.missing }}</dd></div>
      </dl>
    </details>
  </div>
  <ConsoleEmptyState v-else :title="groupsCount ? msg.choose : msg.empty" />
</template>
