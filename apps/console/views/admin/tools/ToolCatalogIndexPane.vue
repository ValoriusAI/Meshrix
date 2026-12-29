<script setup lang="ts">
import { computed, ref } from "vue";
import { scopeLabel, toolRiskLabel } from "../../../composables/console-tool-display-utils";
import { consoleMessages, currentConsoleLocale } from "../../../i18n/console";
import { operationPermissionToolsetName } from "../../../i18n/operation-permission-toolsets";
import type {
  OperationPermissionScope,
  OperationPermissionToolGroup,
} from "../../../lib/operation-permission-client";

const props = withDefaults(defineProps<{
  groups?: OperationPermissionToolGroup[];
  selectedToolsetId?: string;
  toolScopes?: OperationPermissionScope[];
  total: number;
  defaultCount?: number;
  internalCount?: number;
  fingerprint?: string;
}>(), {
  groups: () => [],
  selectedToolsetId: "",
  toolScopes: () => [],
});
const emit = defineEmits<{ "select-toolset": [toolsetId: string] }>();
const msg = computed(() => consoleMessages[currentConsoleLocale.value].toolCatalog);
const showInfo = ref(false);
const current = computed(() => props.groups.find(group => group.id === props.selectedToolsetId));

function changeGroup(event: Event) {
  if (!(event.target instanceof HTMLSelectElement)) return;
  emit("select-toolset", event.target.value);
  event.target.closest(".view-content")?.scrollTo({ top: 0, behavior: "instant" });
}
</script>

<template>
  <div class="catalog-toolbar">
    <label class="catalog-picker choice-field">
      <span>{{ msg.group }}</span>
      <select :aria-label="msg.group" :value="selectedToolsetId" :disabled="!groups.length" @change="changeGroup">
        <option v-if="!current" value="" disabled>{{ msg.choose }}</option>
        <option v-for="group in groups" :key="group.id" :value="group.id">
          {{ operationPermissionToolsetName(group.id, group.label) }} · {{ group.toolCount }}
        </option>
      </select>
    </label>
    <slot />
    <button type="button" class="catalog-info" :aria-expanded="showInfo" @click="showInfo = !showInfo">
      {{ msg.info }}
    </button>
    <dl v-if="showInfo" class="catalog-fields">
      <div><dt>{{ msg.groups }}</dt><dd>{{ groups.length }}</dd></div>
      <div><dt>{{ msg.atomic }}</dt><dd>{{ total }}</dd></div>
      <div v-if="defaultCount != null"><dt>{{ msg.defaults }}</dt><dd>{{ defaultCount }}</dd></div>
      <div v-if="internalCount != null"><dt>{{ msg.internal }}</dt><dd>{{ internalCount }}</dd></div>
      <div><dt>{{ msg.fingerprint }}</dt><dd>{{ fingerprint || msg.unavailable }}</dd></div>
      <template v-if="current">
        <div><dt>{{ msg.group }}</dt><dd>{{ current.id }}</dd></div>
        <div><dt>{{ msg.state }}</dt><dd>{{ current.defaultForAgents ? msg.defaults : current.grantable ? msg.grantable : msg.restricted }}</dd></div>
        <div><dt>{{ msg.risk }}</dt><dd>{{ toolRiskLabel(current.maxRisk) }}</dd></div>
        <div><dt>{{ msg.scope }}</dt><dd>{{ current.requiredScopes.map(id => scopeLabel(id, toolScopes)).join(", ") || msg.missing }}</dd></div>
      </template>
    </dl>
  </div>
</template>
