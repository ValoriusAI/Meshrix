<script setup lang="ts">
import { computed, ref, reactive } from "vue";
import Icon from "../admin/operation-permission/PermissionIcon.vue";
import ConsoleEmptyState from "../ConsoleEmptyState.vue";
import DeskFrame from "./DeskFrame.vue";
import DeskDrawer from "./DeskDrawer.vue";
import { consoleMessages } from "../../i18n/console-messages";
import { countLabels, type Service, type ServiceDraft, type Language } from "./desk-models";
const props = defineProps<{
  locale: Language;
  items: Service[];
  busy?: boolean;
  error?: string;
  advanced?: boolean;
  canCreate: boolean;
  canSetRules: boolean;
  sample?: ServiceDraft;
}>();
const emit = defineEmits<{ refresh: []; manage: [id: string]; access: []; connect: [draft: ServiceDraft] }>();
const c = computed(() => consoleMessages[props.locale].desks);
const query = ref(""),
  group = ref("all"),
  detail = ref(""),
  editor = ref(false),
  issue = ref("");
const draft = reactive<ServiceDraft>({ label: "", url: "", protocol: "http" });
const selected = computed(() => props.items.find((t) => t.id === detail.value));
const filtered = computed(() =>
  props.items.filter((s) =>
    [s.label, s.id, ...s.operations.map((op) => op.key)]
      .join(" ")
      .toLowerCase()
      .includes(query.value.trim().toLowerCase())
  )
);
const tabs = computed(() =>
  countLabels(
    ["all", "http", "mcp", ...(props.items.some((s) => s.protocol === "json-rpc") ? ["json-rpc"] : [])],
    { all: c.value.all, http: "HTTP", mcp: "MCP", "json-rpc": "JSON-RPC" },
    filtered.value.map((item) => item.protocol)
  )
);
const rows = computed(() => filtered.value.filter((s) => group.value === "all" || group.value === s.protocol));
const toolCount = computed(() => props.items.reduce((sum, item) => sum + item.operations.length, 0));
function openForm() {
  issue.value = "";
  Object.assign(draft, props.sample ?? { label: "", url: "", protocol: "http" });
  editor.value = true;
}
function submit() {
  let parsed: URL;
  try {
    parsed = new URL(draft.url.trim());
  } catch {
    issue.value = c.value.urlError;
    return;
  }
  if (
    !["http:", "https:"].includes(parsed.protocol) ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    issue.value = c.value.urlError;
    return;
  }
  if (!draft.label.trim()) {
    issue.value = c.value.required;
    return;
  }
  editor.value = false;
  query.value = "";
  group.value = "all";
  emit("connect", { label: draft.label.trim(), url: draft.url.trim(), protocol: draft.protocol });
}
</script>
<template>
  <DeskFrame
    :title="c.connect"
    :locale="locale"
    :note="c.service + ' ' + items.length + ' · ' + c.tools + ' ' + toolCount"
    :tabs="tabs"
    v-model:active="group"
    :busy="busy"
    :error="error"
    :placeholder="c.searchService"
    v-model:search="query"
    :admin="advanced ? c.gateway : undefined"
    @manage="emit('manage', '')"
    @refresh="emit('refresh')"
    :refresh="advanced"
  >
    <template #actions>
      <button v-if="canCreate" type="button" class="mx-btn mx-main" @click="openForm">
        <Icon name="plus" />{{ c.addService }}
      </button>
    </template>
    <div class="mx-list">
      <div class="mx-row mx-labels">
        <span>{{ c.service }}</span
        ><span class="mx-wide">{{ c.protocol }}</span
        ><span class="mx-wide">{{ c.operationCount }}</span
        ><span>{{ c.status }}</span>
      </div>
      <button
        v-for="service in rows"
        :key="service.id"
        class="mx-row"
        type="button"
        @click="detail = service.id"
      >
        <span class="mx-name"
          ><Icon name="server" :size="19" /><span
            ><strong>{{ service.label }}</strong
            ><small class="mx-mono">{{ service.id }}</small></span
          ></span
        >
        <span class="mx-wide">{{ service.protocol.toUpperCase() }}</span
        ><span class="mx-wide">{{ service.operations.length }}</span>
        <span class="mx-state" :class="{ 'mx-good': !service.disabled }"
          ><Icon :name="service.disabled ? 'deny' : 'allow'" :size="16" />{{
            service.disabled ? c.disabled : c.enabled
          }}</span
        >
        <Icon name="next" :size="15" />
      </button>
    </div>
    <ConsoleEmptyState v-if="!rows.length" :title="busy ? c.busy : items.length ? c.noResults : c.emptyServices"
      ><template #action
        ><button
          v-if="query || group !== 'all'"
          class="mx-link"
          @click="
            query = '';
            group = 'all';
          "
        >
          {{ c.reset }}
        </button></template
      ></ConsoleEmptyState
    >
    <DeskDrawer v-if="editor" :title="c.addService" :close-label="c.close" @close="editor = false">
      <label
        >{{ c.protocol
        }}<span class="mx-select"
          ><select v-model="draft.protocol">
            <option value="http">HTTP</option>
            <option value="mcp">MCP</option>
            <option value="json-rpc">JSON-RPC</option></select
          ><Icon name="down" /></span
      ></label>
      <label>{{ c.name }}<input v-model="draft.label" maxlength="100" autocomplete="off" /></label>
      <label
        >{{ c.endpoint
        }}<input
          v-model="draft.url"
          type="url"
          :placeholder="draft.protocol === 'mcp' ? 'https://example.org/mcp' : 'https://example.org'"
          autocomplete="off"
      /></label>
      <p v-if="issue" class="mx-error" role="alert">{{ issue }}</p>
      <p class="mx-sub">{{ sample ? c.sampleService : c.draftNotice }}</p>
      <template #actions
        ><button type="button" class="mx-btn" @click="editor = false">{{ c.cancel }}</button
        ><button
          type="button"
          class="mx-btn mx-main"
          :disabled="!draft.label.trim() || !draft.url.trim()"
          @click="submit"
        >
          {{ sample ? c.addService : c.next }}<Icon name="arrow" /></button
      ></template>
    </DeskDrawer>
    <DeskDrawer v-if="selected" :title="c.connectionInfo" :close-label="c.close" @close="detail = ''">
      <div>
        <h4>{{ selected.label }}</h4>
        <small>{{ selected.protocol.toUpperCase() }} · {{ selected.disabled ? c.disabled : c.enabled }}</small>
      </div>
      <div class="mx-section">
        <b>{{ c.tools }} · {{ selected.operations.length }}</b>
      </div>
      <ConsoleEmptyState v-if="!selected.operations.length" compact :title="c.emptyTools" />
      <div v-for="op in selected.operations" :key="op.key">
        <div class="mx-inline">
          <b>{{ op.key }}</b
          ><small>{{ op.risk === "read_only" ? c.read : op.risk }}</small>
        </div>
        <code>{{ op.method }} {{ op.path }}</code>
      </div>
      <template #actions>
        <button
          v-if="advanced"
          class="mx-btn"
          @click="
            emit('manage', detail);
            detail = '';
          "
        >
          {{ c.gateway }}
        </button>
        <button
          v-if="canSetRules"
          class="mx-btn mx-main"
          @click="
            detail = '';
            emit('access');
          "
        >
          {{ c.setRules }}
        </button>
        <button v-else-if="!advanced" class="mx-btn" @click="detail = ''">{{ c.close }}</button>
      </template>
    </DeskDrawer>
  </DeskFrame>
</template>
