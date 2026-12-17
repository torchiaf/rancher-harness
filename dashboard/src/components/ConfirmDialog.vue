<script setup lang="ts">
import { ref, watch } from 'vue';

const props = defineProps<{
  open: boolean; title: string; confirmLabel?: string; dismissLabel?: string; confirmIcon?: string; testid?: string;
  /** `primary` for non-destructive confirmations. */
  tone?: 'danger' | 'primary';
  busy?: boolean; error?: string;
}>();

defineEmits<{ confirm: []; cancel: [] }>();

const dialog = ref<HTMLDialogElement | null>(null);

watch(() => props.open, (open) => (open ? dialog.value?.showModal() : dialog.value?.close()));
</script>

<template>
  <dialog
    ref="dialog"
    class="modal"
    @cancel.prevent="$emit('cancel')"
  >
    <h2><i class="icon-warning" /> {{ title }}</h2>
    <div class="body">
      <slot />
    </div>
    <div
      v-if="error"
      class="banner error"
    >
      <i class="icon-error" /> {{ error }}
    </div>
    <footer>
      <button
        type="button"
        class="btn role-secondary"
        :disabled="busy"
        @click="$emit('cancel')"
      >
        {{ dismissLabel || 'Cancel' }}
      </button>
      <button
        type="button"
        class="btn"
        :class="tone === 'primary' ? 'role-primary' : 'role-danger-solid'"
        :disabled="busy"
        :data-testid="testid || 'confirm-delete'"
        @click="$emit('confirm')"
      >
        <i :class="busy ? 'icon-spinner' : confirmIcon || 'icon-trash'" /> {{ confirmLabel || 'Delete' }}
      </button>
    </footer>
  </dialog>
</template>

<style scoped>
  .modal {
    width: min(480px, 94vw);
    padding: 24px;
    border: 1px solid var(--border);
    border-radius: var(--border-radius);
    background: var(--modal-bg);
    color: var(--body-text);
    box-shadow: 0 8px 32px var(--shadow);
  }

  .modal::backdrop {
    background: var(--overlay-bg);
  }

  h2 {
    display: flex;
    align-items: center;
    gap: 10px;
    margin-bottom: 12px;
  }

  h2 i {
    color: var(--error);
  }

  .body {
    color: var(--body-text);
    line-height: 1.5;
  }

  .body :deep(code) {
    word-break: break-all;
  }

  .banner {
    margin-top: 12px;
  }

  footer {
    display: flex;
    justify-content: flex-end;
    gap: 10px;
    margin-top: 20px;
  }

  .role-danger-solid {
    background: var(--error);
    color: #fff;
  }

  .role-danger-solid:hover:not(:disabled) {
    filter: brightness(1.1);
  }

  .icon-error {
    margin-right: 4px;
  }
</style>
