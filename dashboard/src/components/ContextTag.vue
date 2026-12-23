<script setup lang="ts">
/** A tag of a chat message, like rancher-ai-ui's: square for the agent it is for, round for an attached file. */
defineProps<{ type: 'agent' | 'file'; label: string; title?: string; removable?: boolean; locked?: boolean }>();
defineEmits<{ remove: [] }>();
</script>

<template>
  <span
    class="context-tag"
    :class="type"
    :title="title"
    :data-testid="`tag-${ type }-${ label }`"
  >
    <i :class="locked ? 'icon-lock' : type === 'agent' ? 'icon-tag-alt' : 'icon-file'" />
    <span class="label">{{ label }}</span>
    <button
      v-if="removable"
      type="button"
      :aria-label="`Remove ${ label }`"
      :title="`Remove ${ label }`"
      @click="$emit('remove')"
    >
      <i class="icon-close" />
    </button>
  </span>
</template>

<style scoped>
  .context-tag {
    --tag: var(--primary);

    display: inline-flex;
    align-items: center;
    gap: 6px;
    max-width: 100%;
    height: 24px;
    padding: 0 8px;
    border: 1px solid color-mix(in srgb, var(--tag) 50%, transparent);
    border-radius: 3px;
    background: color-mix(in srgb, var(--tag) 14%, transparent);
    color: var(--tag);
    font-size: 12px;
    line-height: 1;
  }

  .context-tag.file {
    --tag: var(--link);

    padding: 0 10px;
    border-radius: 999px;
  }

  /* The font sits low in its line: raised by 1px to be level with the icons. */
  .label {
    padding-bottom: 2px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    line-height: normal;
  }

  .agent .label {
    font-weight: 700;
  }

  i {
    display: block;
    line-height: 1;
  }

  button {
    display: inline-flex;
    padding: 0;
    border: 0;
    background: none;
    color: inherit;
    font-size: 10px;
    cursor: pointer;
  }

  button:hover {
    color: var(--error);
  }

  button:focus-visible {
    outline: 2px solid var(--primary);
    outline-offset: 2px;
  }
</style>
