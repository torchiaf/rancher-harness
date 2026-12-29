<script setup lang="ts">
import { ZOOM_MAX, ZOOM_MIN } from '../composables/useGraphCanvas.ts';

/** The zoom buttons in the top-left corner of a graph. */
defineProps<{ zoom: number }>();
defineEmits<{ zoom: [value: number]; fit: [] }>();
</script>

<template>
  <div
    class="graph-zoom"
    data-testid="graph-zoom"
    @click.stop
  >
    <button
      class="btn btn-sm role-tertiary"
      aria-label="Zoom out"
      title="Zoom out (Ctrl/⌘ + wheel)"
      :disabled="zoom <= ZOOM_MIN"
      @click="$emit('zoom', zoom - 0.1)"
    >
      <i class="icon-minus" />
    </button>
    <button
      class="btn btn-sm role-tertiary level"
      aria-label="Reset zoom"
      title="Reset zoom to 100%"
      data-testid="graph-zoom-level"
      @click="$emit('zoom', 1)"
    >
      {{ Math.round(zoom * 100) }}%
    </button>
    <button
      class="btn btn-sm role-tertiary"
      aria-label="Zoom in"
      title="Zoom in (Ctrl/⌘ + wheel)"
      :disabled="zoom >= ZOOM_MAX"
      @click="$emit('zoom', zoom + 0.1)"
    >
      <i class="icon-plus" />
    </button>
    <button
      class="btn btn-sm role-tertiary"
      aria-label="Fit to screen"
      title="Fit the whole graph on the screen"
      @click="$emit('fit')"
    >
      Fit
    </button>
  </div>
</template>

<style scoped>
  /* Top-left corner, as far from the panel's left edge as from its top; its top does not move when zooming changes
     the panel's height, so the buttons stay under the pointer. */
  .graph-zoom {
    position: absolute;
    top: 12px;
    left: 12px;
    z-index: 2;
    display: flex;
    gap: 4px;
    background: var(--box-bg);
    border-radius: var(--border-radius);
  }

  .btn {
    min-width: 32px;
    padding: 0 8px;
  }

  .level {
    min-width: 56px;
  }
</style>
