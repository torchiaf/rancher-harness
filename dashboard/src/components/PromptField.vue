<script setup lang="ts">
import { ref } from 'vue';
import { formatSize, pastedFiles, withFiles, type AttachmentDraft } from '../attachments.ts';

export type { AttachmentDraft } from '../attachments.ts';

const props = withDefaults(defineProps<{
  id: string;
  label: string;
  modelValue: string;
  attachments: AttachmentDraft[];
  rows?: number;
  placeholder?: string;
  testid?: string;
}>(), {
  rows:        2,
  placeholder: '',
  testid:      undefined
});

const emit = defineEmits<{
  'update:modelValue': [value: string];
  'update:attachments': [files: AttachmentDraft[]];
}>();

const picker = ref<HTMLInputElement | null>(null);
const fileError = ref('');

async function onPick(e: Event): Promise<void> {
  const input = e.target as HTMLInputElement;
  const picked = Array.from(input.files || []);

  input.value = '';
  await addFiles(picked);
}

async function onPaste(e: ClipboardEvent): Promise<void> {
  await addFiles(pastedFiles(e));
}

async function addFiles(picked: File[]): Promise<void> {
  if (!picked.length) {
    return;
  }
  const { files, error } = await withFiles(props.attachments, picked);

  fileError.value = error;
  emit('update:attachments', files);
}

function remove(index: number): void {
  fileError.value = '';
  emit('update:attachments', props.attachments.filter((_, i) => i !== index));
}
</script>

<template>
  <div class="prompt-field">
    <div class="labeled-input">
      <label :for="id">{{ label }}</label>
      <textarea
        :id="id"
        :value="modelValue"
        :rows="rows"
        :placeholder="placeholder"
        :data-testid="testid"
        @input="$emit('update:modelValue', ($event.target as HTMLTextAreaElement).value)"
        @paste="onPaste"
      />
    </div>
    <div class="attachments">
      <button
        type="button"
        class="btn btn-sm role-tertiary attach-btn"
        :data-testid="`${ id }-attach`"
        @click="picker?.click()"
      >
        <i class="icon-plus" /> Attach files
      </button>
      <input
        ref="picker"
        type="file"
        multiple
        class="file-input"
        @change="onPick"
      >
      <span
        v-for="(f, i) in attachments"
        :key="`${ f.name }-${ i }`"
        class="tag outline file-tag"
        :title="`${ f.name } (${ formatSize(f.size) })`"
      >
        <span class="file-name">{{ f.name }}</span>
        <button
          type="button"
          class="file-remove"
          :title="`Remove ${ f.name }`"
          :aria-label="`Remove ${ f.name }`"
          @click="remove(i)"
        >
          ×
        </button>
      </span>
    </div>
    <p
      v-if="fileError"
      class="file-error"
    >
      {{ fileError }}
    </p>
  </div>
</template>

<style scoped>
  .prompt-field {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .attachments {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
  }

  .file-input {
    display: none;
  }

  .file-tag {
    gap: 4px;
    max-width: 100%;
    padding-right: 4px;
  }

  .file-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    max-width: 240px;
  }

  .file-remove {
    border: 0;
    padding: 0 2px;
    background: transparent;
    color: var(--muted);
    cursor: pointer;
    font-size: 14px;
    line-height: 1;
  }

  .file-remove:hover {
    color: var(--error);
  }

  .file-error {
    margin: 0;
    color: var(--error);
    font-size: 12px;
  }
</style>
