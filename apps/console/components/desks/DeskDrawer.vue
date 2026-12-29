<script setup lang="ts">
import { onMounted, onBeforeUnmount, ref } from "vue";
import Icon from "../admin/operation-permission/PermissionIcon.vue";
defineProps<{ title: string; closeLabel: string }>();
const emit = defineEmits<{ close: [] }>();
const dialog = ref<HTMLDialogElement>();
onMounted(() => dialog.value?.showModal());
onBeforeUnmount(() => {
  if (dialog.value?.open) dialog.value.close();
});
</script>
<template>
  <dialog
    ref="dialog"
    class="mx-drawer"
    :aria-label="title"
    @click.self="emit('close')"
    @cancel.prevent="emit('close')"
  >
    <article>
      <header>
        <h3>{{ title }}</h3>
        <button type="button" class="mx-icon" :aria-label="closeLabel" @click="emit('close')">
          <Icon name="x" />
        </button>
      </header>
      <div class="mx-inner"><slot /></div>
      <footer v-if="$slots.actions"><slot name="actions" /></footer>
    </article>
  </dialog>
</template>
