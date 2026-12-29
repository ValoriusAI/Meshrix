<script setup lang="ts">
withDefaults(defineProps<{ name: string; size?: number }>(), { size: 17 });
const paths: Record<string, string> = {
  plus: "M5 12h14M12 5v14",
  server: "M4 3h16v7H4ZM4 14h16v7H4ZM7 6.5h1M7 17.5h1",
  folder: "M3 6q0-2 2-2h4l2 3h9q1 0 1 2v9q0 2-2 2H5q-2 0-2-2ZM3 10h18",
  file: "M5 3h9l5 5v13H5Zm9 0v6h5M9 13h6m-6 4h4",
  arrow: "M3 12h17m-6-6 6 6-6 6",
  screen: "M3 4h18v13H3ZM12 17v4m-5 0h10",
  send: "M3 11 21 3l-8 18-2-8-8-2Zm8 2L21 3",
  activity: "M2 12h5l3-9 4 18 3-9h5",
  share:
    "M7 10l10-5M7 14l10 5M2 12a3 3 0 1 0 6 0 3 3 0 1 0-6 0ZM16 5a2.5 2.5 0 1 0 5 0 2.5 2.5 0 1 0-5 0ZM16 19a2.5 2.5 0 1 0 5 0 2.5 2.5 0 1 0-5 0Z",
  branch: "M5 4v12a3 3 0 1 0 4 0V4M9 15c6 0 8-3 8-8M14 5a3 3 0 1 0 6 0 3 3 0 1 0-6 0Z",
  copy: "M8 8h12v13H8ZM4 16H3V3h12v1",
  clock: "M3 12a9 9 0 1 0 18 0 9 9 0 1 0-18 0ZM12 7v5l4 2",

  reset: "M3 4v6h6M3 10a9 9 0 1 1 1.4 7",
  inbox: "M3 12l3.4-7h11.2l3.4 7v6a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-6ZM3 12h5l2 3h4l2-3h5",
  history: "M3 4v6h5M3 10a9 9 0 1 1 1.5 7M12 7v5l3.5 2",
  search: "M18 10.5a7.4 7.4 0 1 1-14.8 0 7.4 7.4 0 0 1 14.8 0ZM16 16l5 5",
  x: "M5 5l14 14M5 19 19 5",
  down: "M6 9l6 6 6-6",
  next: "M9 5l7 7-7 7",
  back: "M20 12H4m7-7-7 7 7 7",
  check: "M5 12l4 4L19 6",
  allow: "M3 12a9 9 0 1 0 18 0 9 9 0 1 0-18 0ZM8 12l3 3 5-6",
  deny: "M3 12a9 9 0 1 0 18 0 9 9 0 1 0-18 0ZM6 6l12 12",
  ask: "M3 12a9 9 0 1 0 18 0 9 9 0 1 0-18 0ZM12 7v5l3 2",
  lock: "M6 10h12q2 0 2 2v7q0 2-2 2H6q-2 0-2-2v-7q0-2 2-2ZM8 10V7a4 4 0 0 1 8 0v3m-4 4v3",
  key: "M13 5a5 5 0 1 1 2 8L7 21H3v-4l8-8a5 5 0 0 1 2-4Zm3.7 2.3h.1",
  test: "M9 3h6M10 3v6L4 19q-1 2 1 2h14q2 0 1-2L14 9V3M8 14h8",
  cube: "M12 2l9 5v10l-9 5-9-5V7l9-5ZM3 7l9 5 9-5m-9 5v10",
};
</script>
<template>
  <svg
    aria-hidden="true"
    :width="size"
    :height="size"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="1.7"
    stroke-linecap="round"
    stroke-linejoin="round"
  >
    <path :d="paths[name]" />
  </svg>
</template>
