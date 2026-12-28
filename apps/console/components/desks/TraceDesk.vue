<script setup lang="ts">
import { computed, ref, watch } from "vue";
import Icon from "../admin/operation-permission/PermissionIcon.vue";
import ConsoleEmptyState from "../ConsoleEmptyState.vue";
import DeskFrame from "./DeskFrame.vue";
import DeskDrawer from "./DeskDrawer.vue";
import { consoleMessages } from "../../i18n/console-messages";
import { formatMoment, statusKey, type Activity, type Language } from "./desk-models";
const props = defineProps<{
  locale: Language;
  items: Activity[];
  busy?: boolean;
  error?: string;
  advanced?: boolean;
  approval?: boolean;
}>();
const emit = defineEmits<{ refresh: []; manage: []; approve: [] }>();
const c = computed(() => consoleMessages[props.locale].desks);
const query = ref(""),
  tab = ref("all"),
  id = ref(""),
  limit = ref(35);
const visible = computed(() =>
  props.items
    .filter((row) =>
      [row.name, row.tool, row.origin, row.error, row.status, c.value[statusKey(row.status)]]
        .join(" ")
        .toLowerCase()
        .includes(query.value.trim().toLowerCase())
    )
    .sort((a, b) => (Date.parse(b.time) || 0) - (Date.parse(a.time) || 0))
);
function matches(item: Activity, key: string) {
  if (key === "all") return true;
  if (key === "review") return item.kind === "review";
  return ["failed", "rejected", "denied", "unknown"].includes(statusKey(item.status));
}
const selected = computed(() => props.items.find((row) => row.key === id.value));
const tabs = computed(() =>
  ["all", "review", "attention"].map((key) => ({
    key,
    label: c.value[key],
    meta: String(visible.value.filter((item) => matches(item, key)).length),
  }))
);
const rows = computed(() => visible.value.filter((item) => matches(item, tab.value)));
function state(item: Activity) {
  const key = statusKey(item.status);
  return key === "unknown" && item.status ? item.status : c.value[key];
}
watch([query, tab], () => {
  limit.value = 35;
});
function approve() {
  id.value = "";
  emit("approve");
}
</script>
<template>
  <DeskFrame
    :locale="locale"
    :title="c.trace"
    :note="c.byTime"
    v-model:active="tab"
    :tabs="tabs"
    :placeholder="c.searchLog"
    v-model:search="query"
    :error="error"
    :busy="busy"
    :admin="advanced ? c.stats : undefined"
    @manage="emit('manage')"
    @refresh="emit('refresh')"
    :refresh="advanced"
  >
    <template #actions
      ><button v-if="approval" type="button" class="mx-btn mx-main" @click="approve">
        <Icon name="inbox" />{{ consoleMessages[locale].permissionDesk.approval }}
      </button></template
    >
    <div class="mx-list">
      <div class="mx-row mx-labels">
        <span>{{ c.tool }}</span
        ><span class="mx-wide">{{ c.time }}</span
        ><span class="mx-wide">{{ c.duration }}</span
        ><span>{{ c.result }}</span>
      </div>
      <button
        v-for="row in rows.slice(0, limit)"
        class="mx-row"
        type="button"
        :key="row.key"
        @click="id = row.key"
      >
        <span class="mx-name"
          ><Icon :name="row.kind === 'review' ? 'inbox' : 'activity'" /><span
            ><strong>{{ row.name }}</strong
            ><small>{{ row.origin || row.tool || formatMoment(row.time, locale) }}</small></span
          ></span
        >
        <span class="mx-wide">{{ formatMoment(row.time, locale) }}</span>
        <span class="mx-wide">{{ row.duration === null ? "—" : row.duration + " ms" }}</span>
        <span class="mx-state" :class="statusKey(row.status)">{{ state(row) }}</span
        ><Icon name="next" :size="15" />
      </button>
    </div>
    <button v-if="rows.length > limit" class="mx-link" @click="limit += 35">
      {{ c.more }} · {{ rows.length - limit }}
    </button>
    <ConsoleEmptyState v-if="!rows.length" :title="busy ? c.busy : items.length ? c.noResults : c.noLog"
      ><template #action
        ><button
          v-if="query || tab !== 'all'"
          class="mx-link"
          @click="
            query = '';
            tab = 'all';
          "
        >
          {{ c.reset }}</button
        ><slot v-else name="empty" /></template
    ></ConsoleEmptyState>
    <DeskDrawer v-if="selected" :title="c.detailsLog" :close-label="c.close" @close="id = ''">
      <div>
        <h4>{{ selected.name }}</h4>
        <small
          ><span :class="statusKey(selected.status)">{{ state(selected) }}</span> ·
          {{ formatMoment(selected.time, locale) }}</small
        >
      </div>
      <ol v-if="selected.events.length" class="mx-timeline">
        <li v-for="(entry, i) in selected.events" :key="i">
          <div class="mx-inline">
            <b>{{ entry.label }}</b
            ><small v-if="entry.time">{{ formatMoment(entry.time, locale) }}</small>
          </div>
          <p v-if="entry.detail" class="mx-sub">{{ entry.detail }}</p>
        </li>
      </ol>
      <dl class="mx-facts mx-section">
        <div v-if="selected.tool">
          <dt>{{ c.tool }}</dt>
          <dd>
            <code>{{ selected.tool }}</code>
          </dd>
        </div>
        <div v-if="selected.duration !== null">
          <dt>{{ c.duration }}</dt>
          <dd>{{ selected.duration }} ms</dd>
        </div>
        <div v-if="selected.decision">
          <dt>{{ c.decision }}</dt>
          <dd>{{ selected.decision }}</dd>
        </div>
        <div v-if="selected.error">
          <dt>{{ c.code }}</dt>
          <dd class="mx-error">{{ selected.error }}</dd>
        </div>
        <div v-for="(fact, i) in selected.facts" :key="i">
          <dt>{{ fact.label }}</dt>
          <dd>{{ fact.value }}</dd>
        </div>
      </dl>
      <template #actions>
        <button type="button" class="mx-btn" @click="id = ''">{{ c.close }}</button>
        <button
          v-if="approval && statusKey(selected.status) === 'pending'"
          type="button"
          class="mx-btn mx-main"
          @click="approve"
        >
          {{ c.goApprove }}
        </button>
      </template>
    </DeskDrawer>
  </DeskFrame>
</template>
