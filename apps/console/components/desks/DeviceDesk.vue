<script setup lang="ts">
import { computed, ref, watch, nextTick } from "vue";
import { consoleMessages } from "../../i18n/console-messages";
import ConsoleEmptyState from "../ConsoleEmptyState.vue";
import Icon from "../admin/operation-permission/PermissionIcon.vue";
import DeskFrame from "./DeskFrame.vue";
import DeskDrawer from "./DeskDrawer.vue";
import { formatMoment, statusKey, type Station, type Job, type JobInput, type Language } from "./desk-models";
const props = defineProps<{
  locale: Language;
  stations: Station[];
  selected: string;
  jobs: Job[];
  manage: boolean;
  execute: boolean;
  busy?: boolean;
  error?: string;
  advanced?: boolean;
  awaiting?: number;
}>();
const emit = defineEmits<{
  select: [id: string];
  admin: [];
  refresh: [];
  policy: [id: string, allowed: string[]];
  submit: [data: JobInput];
  cancel: [id: string];
}>();
const c = computed(() => consoleMessages[props.locale].desks);
const station = computed(() => props.stations.find((s) => s.id === props.selected));
const active = computed(() => station.value?.state === "active");
const allowed = computed(() => station.value?.capabilities.filter((k) => k.allowed) ?? []);
const tab = ref("tasks"),
  edit = ref<string[] | null>(null),
  intent = ref<"new" | "detail">(),
  taskId = ref(""),
  choice = ref(""),
  scope = ref(""),
  content = ref("{}");
const job = computed(() => props.jobs.find((j) => j.id === taskId.value));
const tabs = computed(() => [
  { key: "tasks", label: c.value.tasks, meta: String(props.jobs.length) },
  { key: "capabilities", label: c.value.capabilities, meta: String(station.value?.capabilities.length ?? 0) },
]);
const choices = computed(() => station.value?.capabilities.filter((k) => k.allowed).map((k) => k.id) ?? []);
const dirty = computed(
  () => edit.value !== null && [...edit.value].sort().join("\n") !== [...choices.value].sort().join("\n")
);
function toggle(id: string) {
  const copy = new Set(edit.value ?? choices.value);
  if (copy.has(id)) copy.delete(id);
  else copy.add(id);
  edit.value = [...copy];
}
watch(
  () => props.selected,
  () => {
    intent.value = undefined;
    tab.value = "tasks";
    edit.value = null;
  }
);
watch(choices, () => {
  if (!dirty.value) edit.value = null;
});
function showForm() {
  choice.value = allowed.value[0]?.id ?? "";
  scope.value = "";
  content.value = "{}";
  intent.value = "new";
}
const valid = computed(() => {
  try {
    JSON.parse(content.value);
    return true;
  } catch {
    return false;
  }
});
const field = computed(() => allowed.value.find((f) => f.id === choice.value)?.field);
const value = ref("");
watch(
  choice,
  () => {
    value.value = field.value?.options[0] ?? "";
    content.value = "{}";
  },
  { flush: "sync" }
);
async function submit() {
  const s = station.value;
  if (!s || !active.value || !props.execute || !allowed.value.some((f) => f.id === choice.value)) return;
  const json = field.value ? JSON.stringify({ [field.value.key]: value.value }) : content.value;
  if (!field.value && !valid.value) return;
  const data = { station: s.id, capability: choice.value, workspace: scope.value, json };
  intent.value = undefined;
  tab.value = "tasks";
  await nextTick();
  emit("submit", data);
}
async function cancel(id: string) {
  intent.value = undefined;
  await nextTick();
  emit("cancel", id);
}
function stateName(state: string) {
  return c.value[statusKey(state)];
}
</script>
<template>
  <DeskFrame
    :title="station?.label || c.devices"
    :choices="stations"
    :selected="selected"
    :locale="locale"
    :note="
      station
        ? [
            active ? c.current : station.state === 'revoked' ? c.revoked : c.inactive,
            station.seen ? c.lastContact + ' ' + station.seen : '',
          ]
            .filter(Boolean)
            .join(' · ')
        : ''
    "
    :tabs="station ? tabs : undefined"
    v-model:active="tab"
    :admin="advanced ? (station ? c.deviceAdmin : c.addDevice) : undefined"
    :error="error"
    :busy="busy"
    :refresh="advanced"
    @select="emit('select', $event)"
    @manage="emit('admin')"
    @refresh="emit('refresh')"
  >
    <template #actions>
      <button v-if="awaiting && advanced" type="button" class="mx-link" @click="emit('admin')">
        {{ c.reviewFirst }} · {{ awaiting }}
      </button>
      <button
        v-if="execute && active"
        type="button"
        class="mx-btn mx-main"
        :disabled="busy || dirty"
        @click="showForm"
      >
        <Icon name="send" />{{ c.newTask }}
      </button>
    </template>
    <ConsoleEmptyState v-if="!station" :title="busy ? c.busy : c.noDevices" />
    <template v-else>
      <div v-if="tab === 'tasks'" class="mx-list">
        <div class="mx-row mx-labels">
          <span>{{ c.task }}</span
          ><span class="mx-wide">{{ c.sent }}</span
          ><span class="mx-wide">{{ c.updated }}</span
          ><span>{{ c.status }}</span>
        </div>
        <button
          v-for="task in jobs"
          class="mx-row"
          :key="task.id"
          type="button"
          @click="
            taskId = task.id;
            intent = 'detail';
          "
        >
          <span class="mx-name"
            ><Icon name="screen" :size="19" /><span
              ><strong>{{ task.label }}</strong
              ><small>{{ task.workspace || station.label }}</small></span
            ></span
          >
          <span class="mx-wide">{{ formatMoment(task.created, locale) }}</span
          ><span class="mx-wide">{{ formatMoment(task.updated, locale) }}</span>
          <span class="mx-state" :class="statusKey(task.state)">{{ stateName(task.state) }}</span
          ><Icon name="next" :size="15" />
        </button>
        <ConsoleEmptyState v-if="!jobs.length" :title="c.noTasks"
          ><template #action
            ><button class="mx-link" @click="tab = 'capabilities'">
              {{ c.capabilities }}<Icon name="arrow" /></button></template
        ></ConsoleEmptyState>
      </div>
      <div v-else class="mx-list">
        <div class="mx-row mx-labels">
          <span>{{ c.capability }}</span
          ><span class="mx-wide">{{ c.revision }}</span
          ><span class="mx-wide"></span><span>{{ c.allowUse }}</span>
        </div>
        <label v-for="k in station.capabilities" :key="k.id" class="mx-row">
          <span class="mx-name"
            ><Icon name="cube" /><span
              ><strong>{{ k.label }}</strong
              ><small class="mx-mono">{{ k.id }}</small></span
            ></span
          >
          <span class="mx-wide">{{ k.revision }}</span
          ><span class="mx-wide"></span>
          <span class="mx-state"
            ><input
              type="checkbox"
              class="mx-check"
              :aria-label="k.label"
              :disabled="!manage || busy || !active"
              :checked="(edit ?? choices).includes(k.id)"
              @change="toggle(k.id)"
            />{{ (edit ?? choices).includes(k.id) ? c.allowed : c.blocked }}</span
          >
        </label>
        <ConsoleEmptyState v-if="!station.capabilities.length" :title="c.noCapabilities" />
      </div>
      <div class="mx-save" v-if="dirty && edit && manage">
        <span>{{ c.unsaved }}</span>
        <div class="mx-actions">
          <button type="button" class="mx-btn" @click="edit = null">{{ c.cancel }}</button
          ><button
            type="button"
            class="mx-btn mx-main"
            :disabled="busy"
            @click="emit('policy', station.id, [...edit])"
          >
            {{ c.saveRules }}
          </button>
        </div>
      </div>
    </template>
    <DeskDrawer
      v-if="intent && station"
      :close-label="c.close"
      :title="intent === 'new' ? c.newTask : c.taskDetails"
      @close="intent = undefined"
    >
      <template v-if="intent === 'new'">
        <div>
          <h4>{{ station.label }}</h4>
          <p class="mx-sub">{{ allowed.length ? c.taskHelp : c.noAllowed }}</p>
        </div>
        <template v-if="allowed.length">
          <label
            >{{ c.capability
            }}<span class="mx-select"
              ><select v-model="choice">
                <option v-for="item in allowed" :value="item.id" :key="item.id">
                  {{ item.label }}
                </option></select
              ><Icon name="down" /></span
          ></label>
          <label v-if="station.spaces.length"
            >{{ c.workspace
            }}<span class="mx-select"
              ><select v-model="scope">
                <option value="">{{ c.defaultSpace }}</option>
                <option v-for="s in station.spaces" :value="s.id" :key="s.id">{{ s.label }}</option></select
              ><Icon name="down" /></span
          ></label>
          <label v-if="field"
            >{{ field.label
            }}<span class="mx-select"
              ><select v-model="value">
                <option v-for="option in field.options" :key="option">{{ option }}</option></select
              ><Icon name="down" /></span
          ></label>
          <label v-else
            >{{ c.taskInput }} · JSON<textarea v-model="content" spellcheck="false" rows="5" /><small
              class="mx-error"
              v-if="!valid"
              >{{ c.jsonError }}</small
            ></label
          >
        </template>
      </template>
      <template v-else-if="job">
        <div>
          <h4>{{ job.label }}</h4>
          <small
            >{{ station.label }} · <b :class="statusKey(job.state)">{{ stateName(job.state) }}</b></small
          >
        </div>
        <dl class="mx-facts">
          <div>
            <dt>{{ c.sent }}</dt>
            <dd>{{ formatMoment(job.created, locale) }}</dd>
          </div>
          <div>
            <dt>{{ c.updated }}</dt>
            <dd>{{ formatMoment(job.updated, locale) }}</dd>
          </div>
          <div v-if="job.workspace">
            <dt>{{ c.workspace }}</dt>
            <dd>{{ job.workspace }}</dd>
          </div>
        </dl>
        <div v-if="job.result" class="mx-section">
          <small>{{ c.result }}</small>
          <pre>{{ job.result }}</pre>
        </div>
        <p v-if="job.error" class="mx-error">{{ job.error }}</p>
      </template>
      <template #actions>
        <button type="button" class="mx-btn" @click="intent = undefined">{{ c.close }}</button>
        <button
          type="button"
          v-if="intent === 'new' && allowed.length"
          class="mx-btn mx-main"
          :disabled="busy || !active || !valid || !choice"
          @click="submit"
        >
          {{ c.submit }}
        </button>
        <button
          type="button"
          v-else-if="intent === 'new'"
          class="mx-btn mx-main"
          @click="
            intent = undefined;
            tab = 'capabilities';
          "
        >
          {{ c.capabilities }}
        </button>
        <button
          type="button"
          v-else-if="job?.canCancel && execute"
          class="mx-btn mx-danger"
          :disabled="busy"
          @click="cancel(job.id)"
        >
          {{ c.cancelTask }}
        </button>
      </template>
    </DeskDrawer>
  </DeskFrame>
</template>
