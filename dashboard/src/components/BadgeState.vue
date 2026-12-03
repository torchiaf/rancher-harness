<script setup lang="ts">
defineProps<{ state: string; label?: string }>();
</script>

<template>
  <span
    class="badge-state"
    :class="state"
  >{{ label || state }}</span>
</template>
