<script setup lang="ts">
import { computed, type Ref } from "vue";
import { useServerConsoleShellContext } from "#meshrix/console/server-console-shell-context";
import {
  useApprovalFlowViewController,
  type ApprovalFlowCard,
} from "../../../composables/console-approval-flow-view-controller";
import { toolName } from "../../desks/desk-models";
import { currentConsoleLocale, resolveEffectiveConsoleLocale } from "../../../i18n/console";
import {
  previewToolPolicy,
  type OperationPermissionCatalog,
  type OperationPermissionGrant,
} from "../../../lib/operation-permission-client";
import { operationPermissionToolsetName } from "../../../i18n/operation-permission-toolsets";
import PermissionDesk from "./PermissionDesk.vue";
import {
  projectSubject,
  patchFor,
  readDecision,
  profileOf,
  type DeskAdapter,
  type Review,
} from "./permission-desk";

defineEmits<{ manage: [] }>();
const session = useServerConsoleShellContext();
const access = session.operationPermission.operationPermissionConsole;
const approvals = useApprovalFlowViewController("all");
const locale = computed(() => resolveEffectiveConsoleLocale(currentConsoleLocale.value));
const readonly = computed(() => !session.access.currentUserScopes.value.includes("runtime:admin"));
const grants: Ref<OperationPermissionGrant[]> = access.toolGrants;
const catalog: Ref<OperationPermissionCatalog | null> = access.operationPermissionCatalogState;
const subjects = computed(() => {
  const state = catalog.value;
  if (!state) return [];
  const tools = state.tools.map((t) => ({ ...t, label: toolName(t.id, t.label, locale.value) }));
  const sets = state.toolsets.map((s) => ({ ...s, label: operationPermissionToolsetName(s.id, s.label) }));
  return grants.value
    .filter((g) => g.enabled && !g.revokedAt && (!g.expiresAt || Date.parse(g.expiresAt) > Date.now()))
    .map((grant) => projectSubject(grant, tools, sets, state.profiles ?? []));
});
const cards: Ref<ApprovalFlowCard[]> = approvals.approvalFlowCards;
const reviews = computed<Review[]>(() =>
  cards.value.map((card) => ({
    id: card.key,
    title: toolName(card.pendingOperation.toolId, card.title, locale.value),
    description: card.summary,
    pending: card.pendingOperation.status === "pending",
    layered: !!card.pendingOperation.approvalLayers?.length,
    status: card.decisionStatus.value,
    facts: [...card.facts, card.decisionStatus, card.executionStatus],
  }))
);
function grantFor(id: string) {
  const grant = grants.value.find((g) => g.id === id);
  if (!grant) throw Error("grant_changed");
  return grant;
}
const adapter: DeskAdapter = {
  async verify(agent, tool, rule) {
    const grant = grantFor(agent.id);
    const profile = profileOf(grant, catalog.value?.profiles ?? []);
    const response: unknown = await previewToolPolicy({
      toolId: tool.id,
      grantId: agent.id,
      input: {},
      dryRun: true,
      ...(profile ? { profileId: profile.id } : {}),
      ...(rule !== tool.rule ? { grant: { toolRule: rule } } : {}),
    });
    return readDecision(response);
  },
  async save(agent, edits) {
    if (readonly.value) throw Error("read_only");
    const grant = grantFor(agent.id);
    const patch = patchFor(grant, agent, edits);
    if (!(await access.updateGrant(grant, patch))) throw Error("grant_changed");
    await approvals.refreshApprovalFlow();
  },
  async resolve(review, approve) {
    const item = cards.value.find((card) => card.key === review.id)?.pendingOperation;
    if (!item || item.status !== "pending" || readonly.value) return false;
    // Preserve the normal confirmation, layered review and resume path.
    return approve ? approvals.approvePendingOperation(item) : approvals.rejectPendingOperation(item);
  },
};
async function refresh() {
  await Promise.all([access.refreshOperationPermission({ silent: true }), approvals.refreshApprovalFlow()]);
}
</script>
<template>
  <PermissionDesk
    :subjects="subjects"
    :reviews="reviews"
    :locale="locale"
    :adapter="adapter"
    :readonly="readonly"
    :loading="!catalog || approvals.approvalFlowLoading.value"
    @refresh="refresh"
    @manage="$emit('manage')"
  />
</template>
