<script setup lang="ts">
import { ref, computed, watch } from "vue";
import { useServerConsoleShellContext } from "#meshrix/console/server-console-shell-context";
import { consoleMessages, currentConsoleLocale, resolveEffectiveConsoleLocale } from "../../i18n/console";
import { readWorkspaceText, submitWorkspaceAsset } from "../../lib/workspaces-client";
import WorkspaceDesk from "./WorkspaceDesk.vue";
import type { Space, SpaceFile, Snapshot, Checkpoint, Item } from "./desk-models";
defineEmits<{ manage: [] }>();
const shell = useServerConsoleShellContext();
const ws = shell.workspaces.workspacesConsole;
const language = computed(() => resolveEffectiveConsoleLocale(currentConsoleLocale.value));
const c = computed(() => consoleMessages[language.value].desks);
const write = computed(() => shell.access.currentUserScopes.value.includes("workspace:write"));
const maintain = computed(() => shell.access.currentUserScopes.value.includes("workspace:maintain"));
const workspaces = computed<Space[]>(() =>
  ws.workspaces.value.map(
    (space: { workspaceId: string; title: string; objective?: string; accessibleWorkspaceIds?: string[] }) => ({
      id: space.workspaceId,
      label: space.title || space.workspaceId,
      description: space.objective || "",
      accessible: space.accessibleWorkspaceIds ?? [],
    })
  )
);
watch(
  workspaces,
  (list) => {
    if (!list.length) {
      ws.selectedId.value = "";
      return;
    }
    if (!list.some((item) => item.id === ws.selectedId.value)) ws.selectedId.value = list[0]?.id ?? "";
  },
  { immediate: true }
);
const files = computed<SpaceFile[]>(() =>
  (ws.workspaceFilesData.value?.files ?? []).map(
    (file: { relativePath: string; type: string; sizeBytes: number }) => ({
      path: file.relativePath.replace(/\/$/, ""),
      folder: file.type === "directory",
      size: file.sizeBytes || 0,
    })
  )
);
const trees = computed<Item[]>(() =>
  ws.workspaceCheckpointTrees.value.map((t: { treeId: string; label?: string }) => ({
    id: t.treeId,
    label: t.label || t.treeId,
  }))
);
const checkpoints = computed<Checkpoint[]>(() =>
  ws.workspaceCheckpointNodes.value.map(
    (n: { nodeId: string; label?: string; updatedAt?: string; createdAt?: string }) => ({
      id: n.nodeId,
      label: n.label || c.value.checkpoint,
      time: n.updatedAt || n.createdAt || "",
      count: ws.checkpointNodeFileCount(n),
    })
  )
);
const preview = computed<Snapshot | undefined>(() => {
  const plan = ws.workspaceCheckpointPreviewRestore.value;
  if (!plan?.dryRun || !Array.isArray(plan.actions)) return;
  return {
    id: ws.selectedCheckpointNodeId.value,
    changes: plan.actions.map(
      (entry: { kind?: string; action?: string; type?: string; path?: string; relativePath?: string }) => ({
        action: entry.action || entry.kind || entry.type || c.value.action,
        path: entry.relativePath || entry.path || "—",
      })
    ),
  };
});
const saving = ref(false);
const busy = computed(() => saving.value || ws.isBusyPrefix("ws:"));
async function run(action: () => Promise<void>) {
  if (busy.value) return;
  saving.value = true;
  ws.localError.value = "";
  ws.workspaceCheckpointError.value = "";
  try {
    await action();
  } catch (e) {
    ws.localError.value = e instanceof Error ? e.message : c.value.error;
  } finally {
    saving.value = false;
  }
}
function select(id: string) {
  if (!busy.value) ws.selectedId.value = id;
}
async function refresh() {
  await run(async () => {
    await ws.load();
    if (ws.selectedId.value) await ws.loadChain(ws.selectedId.value);
  });
}
async function create(title: string, objective: string) {
  if (!write.value) return;
  await run(async () => {
    const before = new Set(workspaces.value.map((x) => x.id));
    Object.assign(ws.createForm, { title, objective, parentWorkspaceId: "" });
    await ws.createWorkspace();
    const added = workspaces.value.find((x) => x.label === title && !before.has(x.id));
    if (added) ws.selectedId.value = added.id;
  });
}
async function save(path: string, text: string) {
  const id = ws.selectedId.value;
  if (!id || !write.value) return;
  await run(async () => {
    await submitWorkspaceAsset({
      workspaceId: id,
      submitKind: "file",
      target: { kind: "workspaceFolder", path },
      content: { content: text },
      policy: { dataClass: "internal" },
      overwrite: false,
    });
    if (id === ws.selectedId.value) await ws.loadChain(id);
  });
}
async function share(id: string, enabled: boolean) {
  if (!maintain.value || !id || id === ws.selectedId.value) return;
  await run(async () => {
    Object.assign(ws.shareForm, { targetWorkspaceId: id, action: enabled ? "share" : "unshare" });
    await ws.shareOrUnshare();
    if (ws.localError.value === "Request failed: 403") ws.localError.value = c.value.shareDenied;
  });
}
async function restore(id: string) {
  if (!maintain.value || preview.value?.id !== id || !checkpoints.value.some((item) => item.id === id)) return;
  await run(async () => {
    await ws.restoreWorkspaceCheckpoint(id);
  });
}
</script>
<template>
  <WorkspaceDesk
    :locale="language"
    :spaces="workspaces"
    :files="files"
    :trees="trees"
    :tree="ws.selectedCheckpointTreeId.value"
    :preview="preview"
    :checkpoints="checkpoints"
    :selected="ws.selectedId.value"
    :read-file="shell.access.currentUserScopes.value.includes('storage:read') ? readWorkspaceText : undefined"
    :write="write"
    :can-restore="maintain"
    :busy="busy"
    :error="ws.localError.value || ws.workspaceCheckpointError.value"
    advanced
    @manage="$emit('manage')"
    @select="select"
    @refresh="refresh"
    @create="create"
    @save="save"
    @share="share"
    @tree="ws.loadWorkspaceCheckpointTree"
    @inspect="ws.previewWorkspaceCheckpointRestore"
    @restore="restore"
  />
</template>
