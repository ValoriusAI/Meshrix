<script setup lang="ts">
import { computed, ref } from "vue";
import { useServerConsoleShellContext } from '#meshrix/console/server-console-shell-context';
import ConsoleTrace from '../../components/desks/ConsoleTrace.vue'
import {consoleMessages,currentConsoleLocale} from '../../i18n/console'
import ToolAuditCard from './tools/ToolAuditCard.vue';
import ToolCatalogDetailPane from './tools/ToolCatalogDetailPane.vue';
import ToolCatalogIndexPane from './tools/ToolCatalogIndexPane.vue';
import ToolCatalogSearch from './tools/ToolCatalogSearch.vue';
import ToolGovernancePanel from './tools/ToolGovernancePanel.vue';
import ToolUsageStatsCard from './tools/ToolUsageStatsCard.vue';

const {
  adminView,
} = useServerConsoleShellContext().navigation;
const {
  operationPermissionConsole,
} = useServerConsoleShellContext().operationPermission;

const {
  activeOperationPermissionToolCount = computed(() => 0),
  isBusy = () => false,
  defaultAgentToolCount = computed(() => 0),
  internalOperationPermissionToolCount = computed(() => 0),
  policyPreviewGrantId = ref(""),
  policyPreviewProfileId = ref(""),
  policyPreviewProfileOptionBarOptions = ref([]),
  policyPreviewResult = ref(null),
  policyPreviewToolId = ref(""),
  policyPreviewToolOptionBarOptions = ref([]),
  previewToolPolicy = async () => undefined,
  refreshOperationPermission = async () => undefined,
  selectToolForManagement = () => undefined,
  selectedOperationPermissionToolId = ref(""),
  selectedOperationPermissionToolset = ref(null),
  selectedOperationPermissionToolsetId = ref(""),
  selectedOperationPermissionToolsetTools = ref([]),
  selectOperationPermissionToolset = () => undefined,
  toolGrants = ref([]),
  operationPermissionAuditItems = ref([]),
  operationPermissionCatalogState = ref(null),
  operationPermissionMetricsState = ref(null),
  operationPermissionProfiles = ref([]),
  operationPermissionRiskRows = ref([]),
  operationPermissionStatusRows = ref([]),
  operationPermissionToolGroups = ref([]),
  operationPermissionTools = ref([]),
  operationPermissionToolsets = ref([]),
  toolScopes = ref([]),
} = operationPermissionConsole;

const isCatalogView = computed(() => adminView.value === "toolList" || adminView.value === "tools");
const isGovernanceView = computed(() => adminView.value === "toolGovernance");
const stats=ref(false);
const isStatsView = computed(() => adminView.value === "toolStats");
</script>

<template>
  <section class="tools-layout">
    <div v-if="isCatalogView" class="tool-catalog-workspace">
      <ToolCatalogIndexPane
        :groups="operationPermissionToolGroups"
        :selected-toolset-id="selectedOperationPermissionToolsetId"
        :tool-scopes="toolScopes"
        :total="operationPermissionTools.length"
        :default-count="defaultAgentToolCount"
        :internal-count="internalOperationPermissionToolCount"
        :fingerprint="operationPermissionCatalogState?.fingerprint?.slice(0, 12)"
        @select-toolset="selectOperationPermissionToolset"
      >
        <ToolCatalogSearch
          :tools="operationPermissionTools"
          :toolsets="operationPermissionToolsets"
          :tool-scopes="toolScopes"
          :selected-toolset-id="selectedOperationPermissionToolsetId"
          :selected-tool-id="selectedOperationPermissionToolId"
          @select-toolset="selectOperationPermissionToolset"
          @select-tool="selectToolForManagement"
        />
      </ToolCatalogIndexPane>
      <ToolCatalogDetailPane
        :key="selectedOperationPermissionToolsetId"
        :toolset="selectedOperationPermissionToolset"
        :tools="selectedOperationPermissionToolsetTools"
        :selected-tool-id="selectedOperationPermissionToolId"
        :toolsets="operationPermissionToolsets"
        :tool-scopes="toolScopes"
        :groups-count="operationPermissionToolGroups.length"
      />
    </div>

    <ToolGovernancePanel
      v-else-if="isGovernanceView"
      v-model:policy-preview-tool-id="policyPreviewToolId"
      v-model:policy-preview-profile-id="policyPreviewProfileId"
      v-model:policy-preview-grant-id="policyPreviewGrantId"
      :profiles="operationPermissionProfiles"
      :grants="toolGrants"
      :tool-options="policyPreviewToolOptionBarOptions"
      :profile-options="policyPreviewProfileOptionBarOptions"
      :policy-preview-busy="isBusy('tool-policy-preview')"
      :preview-result="policyPreviewResult"
      @preview="previewToolPolicy"
    />

    <ConsoleTrace v-else-if="isStatsView&&!stats" @manage="stats=true"/>
    <template v-else>
      <button class="table-action" type="button" @click="stats=false">← {{consoleMessages[currentConsoleLocale].desks.trace}}</button>
      <ToolUsageStatsCard
        :catalog-state="operationPermissionCatalogState"
        :active-tool-count="activeOperationPermissionToolCount"
        :tool-count="operationPermissionTools.length"
        :metrics-state="operationPermissionMetricsState"
        :status-rows="operationPermissionStatusRows"
        :risk-rows="operationPermissionRiskRows"
      />
      <ToolAuditCard :items="operationPermissionAuditItems" />
    </template>
  </section>
</template>
