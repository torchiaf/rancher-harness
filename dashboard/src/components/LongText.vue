<script setup lang="ts">
import { computed, ref } from 'vue';
import { isLongText } from '../api.ts';

/**
 * A text of the run header: two lines of it (after its label, when `named`), and "Show more" for all of it in a dialog,
 * with the slot below it.
 */
const props = defineProps<{ icon: string; label: string; text: string; hint?: string; title?: string; named?: boolean; more?: boolean; testid?: string }>();

const dialog = ref<HTMLDialogElement | null>(null);
const isLong = computed(() => props.more || isLongText(props.text));
</script>

<template>
  <div
    class="long-text"
    :data-testid="testid"
  >
    <i :class="icon" />
    <span
      class="text"
      :title="title || label"
    ><b v-if="named">{{ label }}: </b>{{ text }}</span>
    <button
      v-if="isLong"
      type="button"
      class="link-btn"
      :data-testid="`${ testid }-toggle`"
      @click="dialog?.showModal()"
    >
      <i class="icon-document" /> <span class="link-label">Show more</span>
    </button>
    <dialog
      ref="dialog"
      :data-testid="`${ testid }-dialog`"
      @click.self="dialog?.close()"
    >
      <header>
        <h2><i :class="icon" /> {{ label }} <span class="text-muted">{{ hint }}</span></h2>
        <button
          type="button"
          class="btn btn-sm role-link"
          title="Close"
          @click="dialog?.close()"
        >
          <i class="icon-close" />
        </button>
      </header>
      <pre>{{ text }}</pre>
      <slot />
    </dialog>
  </div>
</template>

<style scoped>
  /* Clamped to two lines; the whole of it is in the dialog. */
  .long-text {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    margin-top: 8px;
    color: var(--muted);
    font-size: 13px;
  }

  /* Without its line breaks: with them it would be as wide as its longest line, also a hidden one, far from the button. */
  .text {
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    flex: 0 1 auto;
    min-width: 0;
    overflow: hidden;
    overflow-wrap: anywhere;
  }

  /* Like the SKILL.md link of the agent cards. */
  .long-text .link-btn {
    display: flex;
    flex: none;
    align-items: center;
    gap: 6px;
    margin-left: 6px;
    padding: 0;
    border: 0;
    background: none;
    color: var(--link);
    cursor: pointer;
    font: inherit;
    white-space: nowrap;
  }

  .long-text .link-btn:hover .link-label {
    text-decoration: underline;
  }

  dialog {
    width: min(960px, 94vw);
    max-height: 88vh;
    padding: 0;
    border: 1px solid var(--border);
    border-radius: var(--border-radius);
    background: var(--modal-bg);
    color: var(--body-text);
    box-shadow: 0 8px 32px var(--shadow);
  }

  dialog::backdrop {
    background: var(--overlay-bg);
  }

  dialog[open] {
    display: flex;
    flex-direction: column;
  }

  dialog header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 14px 20px;
    border-bottom: 1px solid var(--border);
  }

  dialog h2 {
    display: flex;
    align-items: center;
    gap: 10px;
    margin: 0;
    font-size: 16px;
  }

  dialog :slotted(h3) {
    margin: 0;
    padding: 14px 20px 8px;
    border-top: 1px solid var(--border);
    color: var(--muted);
    font-size: 13px;
  }

  dialog :slotted(.earlier) {
    margin: 0;
    padding: 0 20px 6px;
    font-size: 12px;
  }

  /* Same as the SKILL.md dialog's content. */
  dialog pre,
  dialog :slotted(pre) {
    flex: 1;
    min-height: 0;
    max-height: none;
    margin: 0;
    padding: 20px;
    border-radius: 0;
    background: var(--yaml-editor-bg);
    overflow: auto;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
</style>
