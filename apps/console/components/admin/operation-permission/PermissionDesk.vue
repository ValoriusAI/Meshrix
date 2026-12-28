<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import ConsoleEmptyState from "../../ConsoleEmptyState.vue";
import MeshrixTabs from "../../MeshrixTabs.vue";
import Icon from "./PermissionIcon.vue";
import { consoleMessages } from "../../../i18n/console-messages";
import {
  explain,
  modeOf,
  sourceOf,
  type Subject,
  type Edit,
  type DeskAdapter,
  type Rule,
  type Row,
  type Review,
  type Decision,
} from "./permission-desk";

const props = defineProps<{
  subjects: Subject[];
  reviews: Review[];
  adapter: DeskAdapter;
  locale: "zh-CN" | "en";
  readonly?: boolean;
  loading?: boolean;
}>();
const emit = defineEmits<{ manage: []; refresh: [] }>();
const c = computed(() => consoleMessages[props.locale].permissionDesk);
const chosen = ref("");
const subject = computed(() => props.subjects.find((a) => a.id === chosen.value) ?? props.subjects[0]);
const page = ref<"tools" | "inbox" | "changes">("tools");
const search = ref("");
const filter = ref("all");
const limit = ref(40);
const tab = ref("pending");
const busy = ref(false);
const alert = ref("");
const dialog = ref<HTMLDialogElement>();
const drafts = ref(new Map<string, { revision: string; edits: Map<string, Rule> }>());
const changes = ref<
  { subject: string; title: string; name: string; before: string; after: string; at: string }[]
>([]);
const edited = computed(() => subject.value && drafts.value.get(subject.value.id));
const stale = computed(() => !!edited.value && edited.value.revision !== subject.value?.revision);
const pending = computed(() => props.reviews.filter((q) => q.pending));
const requests = computed(() => props.reviews.filter((q) => q.pending === (tab.value === "pending")));
const inboxTabs = computed(() =>
  ["pending", "handled"].map((key) => ({
    key,
    label: c.value[key],
    meta: String(key === "pending" ? pending.value.length : props.reviews.length - pending.value.length),
  }))
);
type Panel = { kind: "grant" } | { kind: "review"; id: string } | { kind: "verify"; tool: string };
const panel = ref<Panel>();
const row = computed(() =>
  panel.value?.kind === "verify"
    ? subject.value?.items.find((t) => panel.value?.kind === "verify" && t.id === panel.value.tool)
    : undefined
);
const request = computed(() =>
  panel.value?.kind === "review"
    ? props.reviews.find((q) => panel.value?.kind === "review" && panel.value.id === q.id)
    : undefined
);
const existing = computed(() =>
  pending.value.find((q) => q.subjectId === subject.value?.id && q.toolId === row.value?.id)
);
const decision = ref<Decision>();
const selected = computed(() => row.value && edited.value?.edits.has(row.value.id));
const rule = (item: Row) => edited.value?.edits.get(item.id) ?? item.rule;
const source = (item: Row) =>
  sourceOf(item, rule(item)) === "inherited"
    ? item.set || c.value.inherited
    : c.value[sourceOf(item, rule(item))];
const mode = (item: Row) => modeOf(item, rule(item));
const matches = computed(() =>
  (subject.value?.items ?? []).filter((t) =>
    [t.id, t.name, t.service, t.set].join(" ").toLowerCase().includes(search.value.trim().toLowerCase())
  )
);
const rows = computed(() => matches.value.filter((t) => filter.value === "all" || mode(t) === filter.value));
const tabs = computed(() =>
  ["all", "allow", "ask", "deny"].map((key) => ({
    key,
    label: c.value[key],
    meta: String(matches.value.filter((t) => key === "all" || mode(t) === key).length),
  }))
);
let generation = 0;
function close() {
  generation++;
  if (dialog.value?.open) dialog.value.close();
  panel.value = undefined;
}
function resetFilter() {
  search.value = "";
  filter.value = "all";
}
function open(panelValue: Panel) {
  alert.value = "";
  panel.value = panelValue;
  const el = dialog.value;
  if (el && !el.open) el.showModal();
  if (el) el.scrollTop = 0;
}
watch([search, filter], () => {
  limit.value = 40;
});
watch(
  () => subject.value?.id,
  () => {
    close();
    resetFilter();
    alert.value = "";
  }
);
async function revisit(id: string, name: string) {
  chosen.value = id;
  page.value = "tools";
  await nextTick();
  filter.value = "all";
  search.value = name;
}
watch(
  () => subject.value?.revision,
  () => {
    generation++;
    decision.value = undefined;
    if (!busy.value && panel.value?.kind === "verify") alert.value = c.value.stale;
  }
);
function selection(event: Event): string {
  if (!(event.target instanceof HTMLSelectElement)) throw Error("invalid_selection");
  return event.target.value;
}
function readRule(event: Event): Rule {
  const value = selection(event);
  if (value === "inherit" || value === "ask" || value === "deny") return value;
  throw Error("invalid_rule");
}
function setRule(tool: Row, selection: Rule) {
  const a = subject.value;
  if (!a || tool.lock || props.readonly || busy.value || stale.value) return;
  alert.value = "";
  const edits = new Map(edited.value?.edits);
  if (selection === tool.rule) edits.delete(tool.id);
  else edits.set(tool.id, selection);
  if (edits.size) drafts.value.set(a.id, { revision: a.revision, edits });
  else drafts.value.delete(a.id);
  if (filter.value !== "all" && mode(tool) !== filter.value) filter.value = "all";
}
async function verify(toolId: string) {
  const a = subject.value;
  const tool = a?.items.find((t) => t.id === toolId);
  if (!tool || !a || busy.value) return;
  const n = ++generation;
  decision.value = undefined;
  open({ kind: "verify", tool: toolId });
  try {
    const value = await props.adapter.verify(a, tool, rule(tool));
    if (n === generation) decision.value = value;
  } catch {
    if (n === generation) alert.value = c.value.fail;
  }
}
function verifyFirst() {
  const id =
    edited.value?.edits.keys().next().value ??
    rows.value.find((t) => mode(t) === "ask")?.id ??
    rows.value[0]?.id;
  if (id) void verify(id);
}
async function save(only?: string) {
  const a = subject.value;
  const draft = edited.value;
  if (!a || !draft || stale.value || busy.value || props.readonly) return;
  const edits: Edit[] = [...draft.edits]
    .filter(([id]) => !only || id === only)
    .map(([id, rule]) => ({ id, rule }));
  if (!edits.length) return;
  busy.value = true;
  alert.value = "";
  try {
    await props.adapter.save(a, edits);
    await nextTick();
    const updated = props.subjects.find((s) => s.id === a.id);
    if (!updated || !edits.every((e) => updated.items.find((t) => t.id === e.id)?.rule === e.rule))
      throw Error("grant_not_updated");
    for (const e of edits) {
      const tool = a.items.find((t) => t.id === e.id);
      if (!tool) continue;
      changes.value.unshift({
        subject: a.id,
        title: a.name,
        name: tool.name,
        before: modeOf(tool, tool.rule),
        after: modeOf(tool, e.rule),
        at: new Date().toLocaleTimeString(props.locale),
      });
      draft.edits.delete(e.id);
    }
    if (draft.edits.size) draft.revision = updated.revision;
    else drafts.value.delete(a.id);
    if (only && panel.value?.kind === "verify") {
      busy.value = false;
      await verify(only);
    }
  } catch {
    alert.value = c.value.fail;
  } finally {
    busy.value = false;
  }
}
function inspect(id: string) {
  if (!busy.value) open({ kind: "review", id });
}
async function resolve(approve: boolean) {
  const q = request.value;
  if (!q?.pending || busy.value || props.readonly) return;
  busy.value = true;
  // Release the native dialog before the host presents its confirmation.
  close();
  try {
    const updated = await props.adapter.resolve(q, approve);
    if (updated) {
      page.value = "inbox";
      tab.value = props.reviews.find((r) => r.id === q.id)?.pending ? "pending" : "handled";
    }
  } catch {
    alert.value = c.value.fail;
  } finally {
    busy.value = false;
  }
}
function testRequest() {
  if (!subject.value || !row.value || selected.value || !props.adapter.request) return;
  if (!existing.value) props.adapter.request(subject.value, row.value);
  if (existing.value) inspect(existing.value.id);
}
function showInbox() {
  page.value = "inbox";
  tab.value = "pending";
  emit("refresh");
}
onBeforeUnmount(close);
</script>

<template>
  <div class="permission-desk">
    <div v-if="alert && !panel" class="error" role="alert">
      {{ alert }}
      <button
        class="link"
        @click="
          emit('refresh');
          alert = '';
        "
      >
        {{ c.reload }}
      </button>
    </div>
    <template v-if="page === 'tools'">
      <div class="intro">
        <div class="who" v-if="subject">
          <label class="pick">
            <strong>{{ subject.name }}</strong
            ><Icon name="down" />
            <select
              :aria-label="c.choose"
              :value="subject.id"
              :disabled="busy"
              @change="chosen = selection($event)"
            >
              <option v-for="(a, i) in subjects" :key="a.id" :value="a.id">
                {{ i + 1 }} · {{ a.name }}{{ a.grantName !== a.name ? " · " + a.grantName : ""
                }}{{ drafts.has(a.id) ? " *" : "" }}
              </option>
            </select>
          </label>
          <div class="blurb">
            <span v-if="subject.subtitle">{{ subject.subtitle }} · </span
            ><button class="grant-link" @click="open({ kind: 'grant' })">
              <Icon name="key" :size="15" />{{
                subject.name === subject.grantName ? c.grantDetails : subject.grantName
              }}<Icon name="next" :size="13" />
            </button>
          </div>
        </div>
        <strong v-else class="heading">{{ c.agent }}</strong>
        <div class="actions">
          <button class="icon" :aria-label="c.history" :title="c.history" @click="page = 'changes'">
            <Icon name="history" />
          </button>
          <button class="btn soft" @click="showInbox">
            <Icon name="inbox" />{{ c.approval }} <b v-if="pending.length">{{ pending.length }}</b>
          </button>
          <button
            v-if="subject"
            class="btn primary"
            :disabled="(!rows.length && !edited) || busy || stale"
            @click="verifyFirst"
          >
            <Icon name="test" />{{ c.verifyPolicy }}
          </button>
        </div>
      </div>
      <ConsoleEmptyState v-if="!subject" :title="loading ? c.checking : c.emptyGrant" compact
        ><template #action
          ><button v-if="!loading" class="link" @click="emit('manage')">{{ c.create }}</button></template
        ></ConsoleEmptyState
      >
      <template v-else>
        <small v-if="readonly">{{ c.readonly }}</small>
        <div class="tools-head">
          <MeshrixTabs v-model="filter" :tabs="tabs" :aria-label="c.mode" />
          <div class="search">
            <Icon name="search" :size="16" /><input
              type="search"
              v-model="search"
              :placeholder="c.search"
              :aria-label="c.search"
            /><button v-if="search" :aria-label="c.clear" class="icon" @click="search = ''">
              <Icon name="x" :size="15" />
            </button>
          </div>
        </div>
        <section role="table" :aria-label="c.access">
          <div role="row" class="tr th">
            <span role="columnheader">{{ c.tool }}</span
            ><span role="columnheader" class="service">{{ c.service }}</span>
            <span role="columnheader" class="source">{{ c.source }}</span
            ><span role="columnheader" class="access-label">{{ edited ? c.projected : c.mode }}</span
            ><span role="columnheader" class="last-col">{{ c.action }}</span>
          </div>
          <div
            v-for="item in rows.slice(0, limit)"
            :key="item.id"
            :data-tool="item.id"
            role="row"
            class="tr tool"
            :class="{ dirty: edited?.edits.has(item.id) }"
          >
            <div role="cell" class="item-label">
              <Icon name="cube" :size="18" />
              <div :title="item.name + ' · ' + item.id">
                <strong
                  >{{ item.name
                  }}<i v-if="edited?.edits.has(item.id)" class="dot" :title="c.draft"></i></strong
                ><small>{{ item.id }}</small>
              </div>
            </div>
            <div role="cell" class="service">
              {{ item.service === "operation-backed" ? c.builtIn : item.service }}
            </div>
            <div role="cell" class="source">{{ source(item) }}</div>
            <div role="cell">
              <label v-if="!item.lock && !readonly" class="mode" :class="mode(item)">
                <Icon :name="mode(item)" :size="16" />{{ c[mode(item)] }}<Icon name="down" :size="15" />
                <select
                  :aria-label="item.name + ' · ' + c.mode"
                  :value="rule(item)"
                  :disabled="busy || stale"
                  @change="setRule(item, readRule($event))"
                >
                  <option value="inherit">
                    {{ c[modeOf(item, "inherit")] }} · {{ item.fixed ? c.mandatory : c.inherited }}
                  </option>
                  <option v-if="!item.fixed || rule(item) === 'ask'" value="ask">{{ c.require }}</option>
                  <option value="deny">{{ c.disable }}</option>
                </select>
              </label>
              <button
                v-else
                class="mode"
                :class="mode(item)"
                :aria-label="item.name + ' · ' + c.locked"
                @click="verify(item.id)"
              >
                <Icon :name="mode(item)" :size="16" />{{ c[mode(item)] }}<Icon name="lock" :size="14" />
              </button>
            </div>
            <div role="cell" class="last-col">
              <button class="try" :aria-label="c.verify + ' ' + item.name" @click="verify(item.id)">
                {{ c.verify }}<Icon name="next" :size="14" />
              </button>
            </div>
          </div>
        </section>
        <button class="quiet" v-if="limit < rows.length" @click="limit += 40">
          {{ c.more }} ({{ rows.length - limit }})
        </button>
        <ConsoleEmptyState v-if="!rows.length" :title="subject.items.length ? c.empty : c.noTools" compact
          ><template #action
            ><button v-if="filter !== 'all' || search" class="link" @click="resetFilter">
              {{ c.clearAll }}</button
            ><button v-else-if="!adapter.request" class="link" @click="emit('manage')">
              {{ c.create }}
            </button></template
          ></ConsoleEmptyState
        >
        <div class="savebar" v-if="edited">
          <div>
            <strong>{{ edited.edits.size }} {{ c.changes }}</strong
            ><small v-if="stale">{{ c.stale }}</small
            ><small v-else-if="pending.length">{{ c.impact }}</small>
          </div>
          <div class="actions">
            <button
              class="quiet"
              @click="
                drafts.delete(subject.id);
                alert = '';
                resetFilter();
              "
              :disabled="busy"
            >
              {{ c.discard }}</button
            ><button class="btn primary" @click="save()" :disabled="stale || busy">{{ c.apply }}</button>
          </div>
        </div>
      </template>
    </template>
    <template v-else>
      <div class="intro">
        <div>
          <strong class="heading">{{ page === "inbox" ? c.approval : c.history }}</strong>
          <p class="blurb">{{ page === "inbox" ? c.pendingNote : c.recent }}</p>
        </div>
        <div class="actions">
          <button v-if="page === 'inbox'" class="icon" :aria-label="c.reload" @click="emit('refresh')">
            <Icon name="reset" />
          </button>
          <button class="quiet" @click="page = 'tools'"><Icon name="back" />{{ c.back }}</button>
        </div>
      </div>
      <template v-if="page === 'inbox'">
        <MeshrixTabs v-model="tab" :tabs="inboxTabs" :aria-label="c.approval" />
        <ConsoleEmptyState
          v-if="!requests.length"
          :title="loading ? c.checking : tab === 'pending' ? c.noPending : c.noHandled"
          compact
        ></ConsoleEmptyState>
        <button v-for="q in requests" :key="q.id" class="request" @click="inspect(q.id)">
          <span
            ><strong>{{ q.title }}</strong
            ><small>{{ q.description }}</small></span
          >
          <span>{{ q.status }}</span
          ><Icon name="next" :size="16" />
        </button>
      </template>
      <template v-else>
        <ConsoleEmptyState v-if="!changes.length" :title="c.emptyHistory" compact></ConsoleEmptyState>
        <button v-for="(h, i) in changes" :key="i" class="request" @click="revisit(h.subject, h.name)">
          <span
            ><strong>{{ h.name }}</strong
            ><small>{{ h.title }} · {{ h.at }}</small></span
          ><span>{{ c[h.before] }} → {{ c[h.after] }}</span
          ><Icon name="next" :size="16" />
        </button>
      </template>
    </template>

    <dialog
      class="permission-lock"
      ref="dialog"
      @click.self="close"
      @cancel.prevent="close"
      aria-labelledby="desk-title"
    >
      <article v-if="panel">
        <div class="drawer-head">
          <h2 id="desk-title">
            {{
              panel.kind === "verify" ? c.verifyPolicy : panel.kind === "grant" ? c.grantDetails : c.review
            }}
          </h2>
          <button class="icon" :aria-label="c.close" @click="close"><Icon name="x" /></button>
        </div>
        <div class="error" role="alert" v-if="alert">{{ alert }}</div>
        <section v-if="panel.kind === 'verify' && subject && row" class="inner">
          <div class="identity">
            {{ subject.name
            }}<span v-if="subject.grantName !== subject.name"> · {{ subject.grantName }}</span>
          </div>
          <label class="select-label"
            >{{ c.select
            }}<span
              ><select :value="row.id" :disabled="busy" @change="verify(selection($event))">
                <option v-for="t in subject.items" :key="t.id" :value="t.id">
                  {{ t.name }} · {{ t.service === "operation-backed" ? c.builtIn : t.service }}
                </option></select
              ><Icon name="down" :size="16" /></span
          ></label>
          <p v-if="stale">{{ c.stale }}</p>
          <p v-else-if="!decision && !alert">{{ c.checking }}</p>
          <template v-else-if="decision">
            <div class="finding" aria-live="polite">
              <small>{{ selected ? c.draft : c.current }} · {{ c.checkOnly }}</small>
              <h3 :class="decision.mode">
                <Icon :name="decision.mode === 'confirm' ? 'ask' : decision.mode" :size="23" />{{
                  c[decision.mode + "Title"]
                }}
              </h3>
              <p>{{ c[explain(decision)] }}</p>
              <p v-if="selected" class="prior">
                {{ c.prior }} · {{ c[modeOf(row, row.rule)] }}<br v-if="pending.length" />{{
                  pending.length ? c.impact : ""
                }}
              </p>
            </div>
            <dl>
              <div>
                <dt>{{ c.grant }}</dt>
                <dd>{{ subject.grantName }}</dd>
              </div>
              <div>
                <dt>{{ c.toolset }}</dt>
                <dd>{{ row.set || "—" }}</dd>
              </div>
              <div>
                <dt>{{ c.needed }}</dt>
                <dd>
                  <code>{{ row.scopes.join(", ") || "—" }}</code>
                </dd>
              </div>
              <div>
                <dt>{{ c.source }}</dt>
                <dd>{{ source(row) }}</dd>
              </div>
            </dl>
            <details>
              <summary>{{ c.decision }}</summary>
              <dl>
                <div>
                  <dt>{{ c.tool }}</dt>
                  <dd>
                    <code>{{ row.id }}</code>
                  </dd>
                </div>
                <div>
                  <dt>{{ c.effect }}</dt>
                  <dd>
                    <code>{{ decision.effect }}</code>
                  </dd>
                </div>
                <div>
                  <dt>{{ c.reason }}</dt>
                  <dd>
                    <code>{{ decision.code }}</code>
                  </dd>
                </div>
              </dl>
            </details>
          </template>
        </section>
        <section v-else-if="panel.kind === 'grant' && subject" class="inner">
          <h3>{{ subject.grantName }}</h3>
          <h4>{{ c.scopes }}</h4>
          <div class="scope-list">
            <code v-for="s in subject.scopes" :key="s">{{ s }}</code>
          </div>
          <h4>{{ c.toolset }}</h4>
          <p v-for="s in subject.sets" :key="s">{{ s }}</p>
        </section>
        <section v-else-if="request" class="inner">
          <h3>{{ request.title }}</h3>
          <p>{{ request.description }}</p>
          <dl class="request-dl">
            <div v-for="(fact, i) in request.facts" :key="i">
              <dt>{{ fact.label }}</dt>
              <dd :data-protected="fact.protected ? 'true' : undefined">{{ fact.value }}</dd>
            </div>
          </dl>
          <p>{{ request.pending ? c.once : request.status }}</p>
        </section>
        <p v-else class="inner">{{ c.reviewed }}</p>
        <footer v-if="panel.kind === 'review' && request?.pending && !readonly">
          <button class="btn soft danger" :disabled="busy" @click="resolve(false)">{{ c.reject }}</button>
          <button class="btn primary" :disabled="busy" @click="resolve(true)">
            {{ request.layered ? c.approveLayer : c.approve }}
          </button>
        </footer>
        <footer v-else>
          <button class="quiet" @click="close">{{ c.done }}</button>
          <button
            v-if="panel.kind === 'verify' && row && !stale && selected && decision"
            class="btn primary"
            :disabled="busy"
            @click="save(row.id)"
          >
            {{ c.applyOne }}
          </button>
          <button
            v-else-if="panel.kind === 'verify' && decision?.mode === 'ask' && !selected && adapter.request"
            class="btn primary"
            @click="testRequest"
          >
            {{ existing ? c.viewCall : c.tryCall }}
          </button>
          <button
            v-else-if="panel.kind === 'grant' && !adapter.request"
            class="btn primary"
            @click="
              close();
              emit('manage');
            "
          >
            {{ c.create }}
          </button>
        </footer>
      </article>
    </dialog>
  </div>
</template>
<style scoped src="./permission-desk.css"></style>
