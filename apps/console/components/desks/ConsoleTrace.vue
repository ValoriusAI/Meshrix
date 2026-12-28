<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { useRouter } from "vue-router";
import { useServerConsoleShellContext } from "#meshrix/console/server-console-shell-context";
import { operationPermissionApprovalCard } from "../../composables/console-approval-flow-view-controller";
import {
  listPendingOperations,
  type OperationPermissionAuditItem,
  type OperationPermissionPendingOperation,
  type OperationPermissionPendingOperationsResponse,
} from "../../lib/operation-permission-client";
import { consoleMessages, currentConsoleLocale, resolveEffectiveConsoleLocale } from "../../i18n/console";
import { type Activity, type EventRow, toolName, statusKey } from "./desk-models";
import TraceDesk from "./TraceDesk.vue";
const emit = defineEmits<{ manage: [] }>();
const shell = useServerConsoleShellContext(),
  router = useRouter();
const source = shell.operationPermission.operationPermissionConsole;
const locale = computed(() => resolveEffectiveConsoleLocale(currentConsoleLocale.value));
const c = computed(() => consoleMessages[locale.value].desks);
const reviews = ref<OperationPermissionPendingOperation[]>([]);
const busy = ref(false),
  error = ref("");
const canReview = computed(() => shell.access.canAccessView?.("approval") === true);
async function refresh() {
  if (busy.value) return;
  busy.value = true;
  error.value = "";
  try {
    await source.refreshOperationPermission({ silent: true });
    if (canReview.value) {
      const payload: OperationPermissionPendingOperationsResponse = await listPendingOperations("all", 100);
      reviews.value = payload.pendingOperations;
    }
  } catch {
    error.value = c.value.error;
  } finally {
    busy.value = false;
  }
}
onMounted(refresh);
const publicText = (value: unknown) => (typeof value === "string" && !value.includes("[redacted") ? value : "");
const items = computed<Activity[]>(() => {
  const rows: OperationPermissionAuditItem[] = source.operationPermissionAuditItems.value ?? [];
  const events: Activity[] = rows.map((item, index) => {
    const tool = publicText(item.toolId);
    const fallback =
      source.operationPermissionTools.value.find((t: { id: string }) => t.id === tool)?.label ||
      tool ||
      c.value.redacted;
    const name = toolName(tool, fallback, locale.value);
    const steps: EventRow[] = [];
    if (item.startedAt) steps.push({ label: c.value.started, detail: name, time: item.startedAt });
    if (item.decision)
      steps.push({ label: c.value.decision, detail: publicText(item.decision) || c.value.redacted, time: "" });
    if (item.finishedAt)
      steps.push({ label: c.value.finished, detail: c.value[statusKey(item.status)], time: item.finishedAt });
    return {
      kind: "call",
      key: "call-" + index + "-" + item.startedAt + "-" + tool,
      name,
      tool,
      events: steps,
      origin: publicText(item.agentId) || publicText(item.profileId) || c.value.log,
      time: item.finishedAt || item.startedAt,
      duration: Number.isFinite(item.durationMs) ? item.durationMs : null,
      status: item.status,
      error: publicText(item.errorCode),
      decision: "",
      facts: item.risk ? [{ label: c.value.risk, value: item.risk }] : [],
    };
  });
  for (const op of reviews.value) {
    const card = operationPermissionApprovalCard(op, locale.value);
    const steps: EventRow[] = [];
    if (op.createdAt) steps.push({ label: c.value.newRequest, detail: card.summary, time: op.createdAt });
    if (op.resolvedAt)
      steps.push({ label: c.value.reviewed, detail: card.decisionStatus.value, time: op.resolvedAt });
    if (op.completedAt)
      steps.push({ label: c.value.finished, detail: card.executionStatus.value, time: op.completedAt });
    events.push({
      key: "review-" + op.pendingOperationId,
      kind: "review",
      name: toolName(op.toolId, card.title, locale.value),
      tool: publicText(op.toolId),
      origin: c.value.review,
      events: steps,
      status: op.status,
      time: op.completedAt || op.resolvedAt || op.createdAt || "",
      duration: null,
      decision: card.decisionStatus.value,
      error: publicText(op.errorCode),
      facts: card.facts,
    });
  }
  return events;
});
</script>
<template>
  <TraceDesk
    :locale="locale"
    :busy="busy"
    :items="items"
    :error="error"
    :approval="canReview"
    advanced
    @refresh="refresh"
    @manage="emit('manage')"
    @approve="router.push('/approval')"
  />
</template>
