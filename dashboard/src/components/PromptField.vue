<script setup lang="ts">
import { ref } from 'vue';
import type { AttachmentInput } from '../api.ts';

export interface AttachmentDraft extends AttachmentInput {
  size: number;
}

const MAX_FILES = 10;
const MAX_BYTES = 5 * 1024 * 1024;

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

function formatSize(n: number): string {
  return n >= 1024 * 1024 ? `${ (n / 1024 / 1024).toFixed(1) } MB` : n >= 1024 ? `${ Math.round(n / 1024) } KB` : `${ n } B`;
}

function readBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();

    reader.onload = () => {
      const result = String(reader.result || '');
      const comma = result.indexOf(',');

      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(new Error(`failed to read ${ file.name }`));
    reader.readAsDataURL(file);
  });
}

async function onPick(e: Event): Promise<void> {
  const input = e.target as HTMLInputElement;
  const picked = Array.from(input.files || []);

  input.value = '';
  await addFiles(picked);
}

// Ctrl+V of a file (e.g. a screenshot) attaches it; pasted text is left to the textarea.
async function onPaste(e: ClipboardEvent): Promise<void> {
  const files = Array.from(e.clipboardData?.files || []);

  if (!files.length) {
    return;
  }
  e.preventDefault();
  const now = new Date();
  const stamp = [now.getHours(), now.getMinutes(), now.getSeconds()].map((n) => String(n).padStart(2, '0')).join('');

  // Browsers name every pasted screenshot "image.png": give each a distinct name.
  await addFiles(files.map((f, i) => {
    if (f.name && !/^image\.\w+$/i.test(f.name)) {
      return f;
    }
    const ext = f.type.split('/')[1]?.replace('jpeg', 'jpg') || 'bin';

    return new File([f], `pasted-${ stamp }${ files.length > 1 ? `-${ i + 1 }` : '' }.${ ext }`, { type: f.type });
  }));
}

async function addFiles(picked: File[]): Promise<void> {
  if (!picked.length) {
    return;
  }
  fileError.value = '';

  const next = [...props.attachments];

  for (const file of picked) {
    if (next.length >= MAX_FILES) {
      fileError.value = `At most ${ MAX_FILES } files may be attached.`;
      break;
    }
    if (file.size > MAX_BYTES) {
      fileError.value = `"${ file.name }" exceeds the 5 MB limit.`;
      continue;
    }
    try {
      const content = await readBase64(file);

      next.push({
        name: file.name,
        type: file.type || undefined,
        content,
        size: file.size
      });
    } catch (err) {
      fileError.value = (err as Error).message;
    }
  }
  emit('update:attachments', next);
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

  .attach-btn:not(:hover) {
    background: transparent;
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
