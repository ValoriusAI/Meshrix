<script setup lang="ts">
import { computed } from "vue";
import MeshrixTabs, { type MeshrixTab } from "../MeshrixTabs.vue";
import Icon from "../admin/operation-permission/PermissionIcon.vue";
import { consoleMessages } from "../../i18n/console-messages";
import { valueOf, type Item, type Language } from "./desk-models";
import "./desks.css";
const props = defineProps<{
  locale: Language;
  title: string;
  note?: string;
  choices?: Item[];
  selected?: string;
  tabs?: MeshrixTab[];
  active?: string;
  search?: string;
  placeholder?: string;
  busy?: boolean;
  error?: string;
  refresh?: boolean;
  admin?: string;
}>();
const emit = defineEmits<{
  "update:active": [value: string];
  "update:search": [value: string];
  select: [value: string];
  refresh: [];
  manage: [];
}>();
const c = computed(() => consoleMessages[props.locale].desks);
</script>
<template>
  <section class="mxdesk" :aria-busy="busy">
    <header class="mx-heading">
      <div class="mx-title">
        <label v-if="choices?.length" class="mx-pick"
          ><strong>{{ title }}</strong
          ><Icon name="down" /><select
            :value="selected"
            :aria-label="title"
            :disabled="busy"
            @change="emit('select', valueOf($event))"
          >
            <option v-for="item in choices" :value="item.id" :key="item.id">{{ item.label }}</option>
          </select></label
        >
        <h2 v-else>{{ title }}</h2>
        <p v-if="note">{{ note }}</p>
      </div>
      <div class="mx-actions">
        <button
          v-if="refresh"
          class="mx-icon"
          type="button"
          :title="c.refresh"
          :aria-label="c.refresh"
          :disabled="busy"
          @click="emit('refresh')"
        >
          <Icon name="reset" />
        </button>
        <button
          v-if="admin"
          data-testid="desk-manage"
          type="button"
          class="mx-btn"
          :disabled="busy"
          @click="emit('manage')"
        >
          {{ admin }}
        </button>
        <slot name="actions" />
      </div>
    </header>
    <p v-if="error" class="mx-error" role="alert">{{ error }}</p>
    <div v-if="tabs?.length || placeholder" class="mx-filter">
      <MeshrixTabs
        v-if="tabs"
        :model-value="active || 'all'"
        :aria-label="title"
        :tabs="tabs"
        @update:model-value="emit('update:active', $event)"
      />
      <div v-if="placeholder" class="mx-search">
        <Icon name="search" :size="16" /><input
          type="search"
          class="catalog-query"
          :placeholder="placeholder"
          :aria-label="placeholder"
          :value="search"
          @input="emit('update:search', valueOf($event))"
        /><button v-if="search" type="button" :aria-label="c.reset" @click="emit('update:search', '')">
          <Icon name="x" :size="15" />
        </button>
      </div>
    </div>
    <slot />
  </section>
</template>
