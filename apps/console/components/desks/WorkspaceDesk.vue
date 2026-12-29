<script setup lang="ts">
import { computed, ref, watch, nextTick } from "vue";
import { consoleMessages } from "../../i18n/console-messages";
import Icon from "../admin/operation-permission/PermissionIcon.vue";
import ConsoleEmptyState from "../ConsoleEmptyState.vue";
import DeskFrame from "./DeskFrame.vue";
import DeskDrawer from "./DeskDrawer.vue";
import {
  formatMoment,
  valueOf,
  type Checkpoint,
  type Item,
  type Language,
  type Snapshot,
  type Space,
  type SpaceFile,
} from "./desk-models";
const props = defineProps<{
  locale: Language;
  spaces: Space[];
  selected: string;
  files: SpaceFile[];
  checkpoints: Checkpoint[];
  trees: Item[];
  tree: string;
  preview?: Snapshot;
  busy?: boolean;
  error?: string;
  write: boolean;
  canRestore: boolean;
  advanced?: boolean;
  readFile?: (spaceId: string, path: string) => Promise<string>;
}>();
const emit = defineEmits<{
  select: [id: string];
  refresh: [];
  manage: [];
  tree: [id: string];
  restore: [id: string];
  inspect: [id: string];
  share: [target: string, grant: boolean];
  create: [name: string, objective: string];
  save: [path: string, content: string];
}>();
const c = computed(() => consoleMessages[props.locale].desks);
const space = computed(() => props.spaces.find((s) => s.id === props.selected));
const tab = ref("files"),
  query = ref(""),
  folder = ref("");
const editor = ref<"new" | "file" | "sharing" | "preview" | "view">();
const name = ref(""),
  text = ref(""),
  file = ref<SpaceFile>(),
  checkpoint = ref(""),
  target = ref(""),
  copied = ref(false);
const peers = computed(() => props.spaces.filter((s) => s.id !== props.selected));
const recipients = computed(() => peers.value.filter((s) => s.accessible.includes(props.selected)));
const isShared = computed(() => recipients.value.some((s) => s.id === target.value));
const tabs = computed(() => [
  { key: "files", label: c.value.files, meta: String(props.files.filter((f) => !f.folder).length) },
  { key: "checkpoints", label: c.value.checkpoints, meta: String(props.checkpoints.length) },
  { key: "sharing", label: c.value.sharing, meta: String(recipients.value.length) },
]);
const visible = computed(() => {
  const q = query.value.trim().toLowerCase();
  if (q) return props.files.filter((item) => item.path.toLowerCase().includes(q));
  const seen = new Map<string, SpaceFile>();
  const prefix = folder.value ? folder.value + "/" : "";
  for (const item of props.files) {
    if (!item.path.startsWith(prefix)) continue;
    const child = item.path.slice(prefix.length).split("/")[0];
    if (!child) continue;
    const key = prefix + child;
    seen.set(key, item.path === key ? item : { path: key, folder: true, size: 0 });
  }
  return [...seen.values()].sort((a, b) => Number(b.folder) - Number(a.folder) || a.path.localeCompare(b.path));
});
const snapshot = computed(() => (props.preview?.id === checkpoint.value ? props.preview : null));
const valid = computed(
  () =>
    !!name.value.trim() &&
    !name.value.split("/").some((p) => !p || p === "." || p === "..") &&
    !name.value.includes("\\") &&
    !props.files.some((f) => f.path === name.value.trim())
);
const title = computed(
  () =>
    ({
      new: c.value.newSpace,
      file: c.value.newFile,
      sharing: c.value.sharing,
      preview: c.value.checkpoint,
      view: c.value.file,
    })[editor.value || "view"]
);
function newFile() {
  name.value = folder.value ? folder.value + "/" : "";
  text.value = "";
  editor.value = "file";
}
function newSpace() {
  name.value = "";
  text.value = "";
  editor.value = "new";
}
function choose(path: string) {
  query.value = "";
  folder.value = path;
}
const reading = ref(false),
  readFailed = ref(false);
let latest = 0;
async function open(item: SpaceFile) {
  if (item.folder) {
    choose(item.path);
    return;
  }
  const key = ++latest;
  file.value = { ...item };
  copied.value = false;
  editor.value = "view";
  readFailed.value = false;
  reading.value = false;
  if (
    !props.readFile ||
    item.size > 128 * 1024 ||
    !/[.](md|txt|csv|ts|js|json|css|html|yaml|yml|toml|xml|log|rst)$/i.test(item.path)
  )
    return;
  const spaceId = props.selected;
  reading.value = true;
  try {
    const body = await props.readFile(spaceId, item.path);
    if (key === latest && spaceId === props.selected && editor.value === "view")
      file.value = { ...item, text: body };
  } catch {
    if (key === latest) readFailed.value = true;
  } finally {
    if (key === latest) reading.value = false;
  }
}
function size(n: number) {
  return n < 1024 ? n + " B" : n < 1048576 ? (n / 1024).toFixed(1) + " KB" : (n / 1048576).toFixed(1) + " MB";
}
async function copyPath(path: string) {
  try {
    await navigator.clipboard.writeText(path);
    copied.value = true;
  } catch {
    copied.value = false;
  }
}
async function apply() {
  if (props.busy) return;
  if (editor.value === "new" && name.value.trim()) {
    emit("create", name.value.trim(), text.value.trim());
  } else if (editor.value === "file" && valid.value) {
    emit("save", name.value.trim(), text.value);
  } else if (editor.value === "sharing" && target.value) emit("share", target.value, !isShared.value);
  else if (editor.value === "preview" && snapshot.value && props.canRestore) {
    const id = checkpoint.value;
    editor.value = undefined;
    await nextTick();
    emit("restore", id);
    return;
  } else return;
  await nextTick();
  if (!props.busy && !props.error) editor.value = undefined;
}
watch(
  () => props.busy,
  (busy, was) => {
    if (was && !busy && !props.error && ["new", "file", "sharing"].includes(editor.value || ""))
      editor.value = undefined;
  }
);
watch(
  () => props.selected,
  () => {
    editor.value = undefined;
    tab.value = "files";
    choose("");
  }
);
</script>
<template>
  <DeskFrame
    :locale="locale"
    :title="space?.label || c.share"
    :choices="spaces"
    :selected="selected"
    :note="space?.description"
    :tabs="space ? tabs : undefined"
    v-model:active="tab"
    :placeholder="space && tab === 'files' ? c.searchFiles : undefined"
    v-model:search="query"
    :busy="busy"
    :error="error"
    :admin="advanced ? c.workspaceAdmin : undefined"
    @manage="emit('manage')"
    @select="emit('select', $event)"
    @refresh="emit('refresh')"
    :refresh="advanced"
  >
    <template #actions>
      <button v-if="write" class="mx-btn" :class="{ 'mx-main': !space }" :disabled="busy" @click="newSpace">
        {{ c.newSpace }}
      </button>
      <button v-if="space && write" class="mx-btn mx-main" :disabled="busy" @click="newFile">
        <Icon name="plus" />{{ c.newFile }}
      </button>
    </template>
    <ConsoleEmptyState v-if="!space" :title="busy ? c.busy : c.noWorkspace" />
    <template v-else-if="tab === 'files'">
      <div v-if="folder && !query" class="mx-inline">
        <button class="mx-link" @click="choose(folder.split('/').slice(0, -1).join('/'))">
          <Icon name="back" />{{ folder }}</button
        ><button class="mx-link" @click="choose('')">{{ c.root }}</button>
      </div>
      <div v-if="space.accessible.length" class="mx-inline mx-summary">
        <span>{{ c.source }}</span>
        <div class="mx-actions">
          <button
            v-for="s in spaces.filter((item) => space?.accessible.includes(item.id))"
            type="button"
            class="mx-link"
            :key="s.id"
            @click="emit('select', s.id)"
          >
            {{ s.label }}<Icon name="next" :size="14" />
          </button>
        </div>
      </div>
      <div class="mx-list mx-files">
        <div class="mx-row mx-labels">
          <span>{{ c.name }}</span
          ><span class="mx-wide">{{ c.path }}</span
          ><span class="mx-wide">{{ c.source }}</span
          ><span>{{ c.size }}</span>
        </div>
        <button v-for="f in visible" :key="f.path" class="mx-row" @click="open(f)">
          <span class="mx-name"
            ><Icon :name="f.folder ? 'folder' : 'file'" :size="19" /><span
              ><strong>{{ f.path.split("/").pop() }}</strong
              ><small v-if="query" class="mx-mono">{{ f.path }}</small></span
            ></span
          >
          <span class="mx-wide mx-mono" :title="f.path">{{
            f.path.split("/").slice(0, -1).join("/") || "/"
          }}</span>
          <span class="mx-wide">{{ space.label }}</span
          ><span>{{ f.folder ? c.folder : size(f.size) }}</span
          ><Icon name="next" :size="15" />
        </button>
      </div>
      <ConsoleEmptyState v-if="!visible.length" :title="busy ? c.busy : query ? c.noResults : c.noFiles" />
    </template>
    <template v-else-if="tab === 'checkpoints'">
      <label v-if="trees.length > 1" class="mx-inline mx-summary"
        >{{ c.tree
        }}<span class="mx-select"
          ><select class="mx-choice" :value="tree" :disabled="busy" @change="emit('tree', valueOf($event))">
            <option v-for="branch in trees" :key="branch.id" :value="branch.id">
              {{ branch.label }}
            </option></select
          ><Icon name="down" /></span
      ></label>
      <div class="mx-list">
        <button
          v-for="cp in checkpoints"
          :key="cp.id"
          class="mx-row"
          :disabled="busy"
          @click="
            checkpoint = cp.id;
            editor = 'preview';
            emit('inspect', cp.id);
          "
        >
          <span class="mx-name"
            ><Icon name="history" /><span
              ><strong>{{ cp.label }}</strong
              ><small>{{ formatMoment(cp.time, locale) }}</small></span
            ></span
          >
          <span class="mx-wide">{{ cp.count }} {{ c.files }}</span
          ><span class="mx-wide"></span><span>{{ c.preview }}</span
          ><Icon name="next" />
        </button>
      </div>
      <ConsoleEmptyState v-if="!checkpoints.length" :title="busy ? c.busy : c.noCheckpoints" />
    </template>
    <template v-else>
      <p class="mx-summary">{{ c.workspaceHelp }}</p>
      <div class="mx-list">
        <button
          v-for="s in peers"
          :key="s.id"
          class="mx-row"
          :disabled="busy || !canRestore"
          @click="
            target = s.id;
            editor = 'sharing';
          "
        >
          <span class="mx-name"
            ><Icon name="folder" /><span
              ><strong>{{ s.label }}</strong
              ><small>{{ s.description }}</small></span
            ></span
          >
          <span class="mx-wide"></span><span class="mx-wide"></span
          ><span :class="{ 'mx-good': s.accessible.includes(selected) }">{{
            s.accessible.includes(selected) ? c.shared : c.private
          }}</span
          ><Icon name="next" />
        </button>
      </div>
      <ConsoleEmptyState v-if="!peers.length" :title="c.noSharing" />
    </template>
    <DeskDrawer v-if="editor" :title="title" :close-label="c.close" @close="editor = undefined">
      <template v-if="editor === 'file' || editor === 'new'">
        <label
          >{{ editor === "new" ? c.name : c.fileName
          }}<input
            v-model="name"
            :placeholder="editor === 'file' ? 'notes.md' : ''"
            :disabled="busy"
            autocomplete="off"
        /></label>
        <label
          >{{ editor === "new" ? c.description : c.text }}<textarea v-model="text" :disabled="busy" rows="7" />
        </label>
        <p v-if="editor === 'file' && name && !valid" class="mx-error">{{ c.fileIssue }}</p>
      </template>
      <template v-else-if="editor === 'view' && file">
        <h4>{{ file.path.split("/").pop() }}</h4>
        <dl class="mx-facts">
          <div>
            <dt>{{ c.workspace }}</dt>
            <dd>{{ space?.label }}</dd>
          </div>
          <div>
            <dt>{{ c.path }}</dt>
            <dd>
              <code>{{ file.path }}</code>
            </dd>
          </div>
          <div>
            <dt>{{ c.size }}</dt>
            <dd>{{ size(file.size) }}</dd>
          </div>
        </dl>
        <p v-if="reading" class="mx-sub">{{ c.busy }}</p>
        <p v-else-if="readFailed" class="mx-error">{{ c.error }}</p>
        <pre v-else-if="file.text !== undefined">{{ file.text }}</pre>
      </template>
      <template v-else-if="editor === 'sharing'">
        <dl class="mx-facts">
          <div>
            <dt>{{ c.source }}</dt>
            <dd>{{ space?.label }}</dd>
          </div>
          <div>
            <dt>{{ c.target }}</dt>
            <dd>{{ peers.find((s) => s.id === target)?.label }}</dd>
          </div>
        </dl>
        <p>{{ c.workspaceHelp }}</p>
      </template>
      <template v-else-if="editor === 'preview'">
        <h4>{{ checkpoints.find((item) => item.id === checkpoint)?.label }}</h4>
        <p v-if="!snapshot && !error">{{ c.busy }}</p>
        <template v-if="snapshot"
          ><b>{{ c.changeCount }} · {{ snapshot.changes.length }}</b>
          <dl class="mx-facts">
            <div v-for="(change, i) in snapshot.changes" :key="i">
              <dt>{{ change.action }}</dt>
              <dd>{{ change.path }}</dd>
            </div>
          </dl>
          <p class="mx-sub">{{ c.restoreHint }}</p></template
        >
      </template>
      <p role="alert" v-if="error" class="mx-error">{{ error }}</p>
      <template #actions>
        <button class="mx-btn" @click="editor = undefined">{{ c.close }}</button>
        <button v-if="editor === 'view' && file" class="mx-btn mx-main" @click="copyPath(file.path)">
          {{ copied ? c.copied : c.copy }}
        </button>
        <button
          v-else-if="editor === 'preview' && canRestore"
          class="mx-btn mx-danger"
          :disabled="!snapshot || busy || !!error"
          @click="apply"
        >
          {{ c.restore }}
        </button>
        <button
          v-else-if="editor !== 'preview'"
          class="mx-btn mx-main"
          :disabled="busy || (editor === 'new' && !name.trim()) || (editor === 'file' && !valid)"
          @click="apply"
        >
          {{ editor === "sharing" ? (isShared ? c.unshare : c.grant) : editor === "new" ? c.create : c.save }}
        </button>
      </template>
    </DeskDrawer>
  </DeskFrame>
</template>
