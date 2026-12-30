<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import ConfirmDialog from './ConfirmDialog.vue';
import { api, type HarnessState } from '../api.ts';

// The documents the built-in steps keep across runs (their `state` in builtins.json): download them, or upload a downloaded file.
const state = ref<HarnessState | null>(null);
const loading = ref(true);
const notice = ref('');
const error = ref('');
const input = ref<HTMLInputElement | null>(null);
/** A file picked for upload, waiting for confirmation. */
const pending = ref<{ name: string; documents: Record<string, string>; data: unknown } | null>(null);
const uploading = ref(false);
const uploadError = ref('');

const documents = computed(() => Object.entries(state.value?.documents || {}));

const byteSize = (text: string) => {
  const n = new Blob([text]).size;

  return n >= 1024 ? `${ (n / 1024).toFixed(1) } KB` : `${ n } B`;
};

async function load(): Promise<void> {
  try {
    state.value = await api.state();
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    loading.value = false;
  }
}

/**
 * Saves the state as a file built in the page: a plain link would make the browser download it with a request of its
 * own, which fails behind Rancher's service proxy (the page's fetch calls work there).
 */
async function download(): Promise<void> {
  error.value = '';
  try {
    const { location: _, ...data } = await api.state();
    const url = URL.createObjectURL(new Blob([`${ JSON.stringify(data, null, 2) }\n`], { type: 'application/json' }));
    const a = document.createElement('a');

    a.href = url;
    a.download = `harness-state-${ data.exportedAt.slice(0, 10) }.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  } catch (e) {
    error.value = `Download failed: ${ (e as Error).message }`;
  }
}

async function pick(e: Event): Promise<void> {
  const el = e.target as HTMLInputElement;
  const file = el.files?.[0];

  el.value = '';
  if (!file) {
    return;
  }
  notice.value = '';
  error.value = '';
  let data: { documents?: unknown };

  try {
    data = JSON.parse(await file.text());
  } catch {
    error.value = `${ file.name } is not JSON`;

    return;
  }
  const docs = data?.documents;

  if (!docs || typeof docs !== 'object' || Array.isArray(docs)) {
    error.value = `${ file.name } is not a harness state file (no "documents")`;

    return;
  }
  uploadError.value = '';
  const picked = {
    name:      file.name,
    documents: docs as Record<string, string>,
    data
  };

  // Only a file that overwrites documents this harness already has needs confirming; new ones are imported at once.
  if (Object.keys(picked.documents).some((name) => state.value?.documents[name] !== undefined)) {
    pending.value = picked;
  } else {
    await upload(picked);
  }
}

async function upload(file: { name: string; data: unknown }): Promise<void> {
  uploading.value = true;
  uploadError.value = '';
  try {
    const { imported } = await api.uploadState(file.data);

    notice.value = `Uploaded ${ imported.join(', ') } from ${ file.name }`;
    pending.value = null;
    await load();
  } catch (e) {
    // In the dialog when it is open, else under the buttons.
    (pending.value ? uploadError : error).value = (e as Error).message;
  } finally {
    uploading.value = false;
  }
}

onMounted(load);
</script>

<template>
  <div class="state">
    <div class="masthead">
      <h1><i class="icon-history" /> State</h1>
      <p
        class="text-muted"
        :title="state ? `Saved in ${ state.location }` : undefined"
      >
        What the agents remember from one run to the next. Download it as a backup, or to use it in another harness.
      </p>
    </div>

    <section
      class="box section"
      data-testid="state"
    >
      <ul class="docs">
        <li
          v-for="[name, text] in documents"
          :key="name"
        >
          <details>
            <summary><code>{{ name }}</code> <span class="text-muted">{{ byteSize(text) }}</span></summary>
            <pre class="doc">{{ text }}</pre>
          </details>
        </li>
        <!-- As high as a document: the buttons below stay where they are when it is replaced. -->
        <li
          v-if="!documents.length"
          class="no-docs text-muted"
        >
          <template v-if="loading">
            <i class="icon-spinner" /> Loading…
          </template>
          <template v-else>
            {{ state ? 'No documents yet.' : 'Not available.' }}
          </template>
        </li>
      </ul>
      <div class="actions">
        <button
          type="button"
          class="btn btn-sm role-secondary"
          data-testid="state-download"
          @click="download"
        >
          <i class="icon-download" /> Download
        </button>
        <button
          type="button"
          class="btn btn-sm role-secondary"
          data-testid="state-upload"
          @click="input?.click()"
        >
          <i class="icon-upload" /> Upload…
        </button>
        <input
          ref="input"
          type="file"
          accept=".json,application/json"
          hidden
          @change="pick"
        >
        <span
          v-if="notice"
          class="saved"
          :title="notice"
        ><i class="icon-checkmark" /> {{ notice }}</span>
      </div>
      <div
        v-if="error"
        class="banner error"
      >
        <i class="icon-error" /> {{ error }}
      </div>
    </section>

    <ConfirmDialog
      :open="!!pending"
      :title="`Replace with ${ pending?.name || '' }?`"
      confirm-label="Replace"
      confirm-icon="icon-copy"
      testid="confirm-upload"
      :busy="uploading"
      :error="uploadError"
      @cancel="pending = null"
      @confirm="pending && upload(pending)"
    >
      <p>These documents of this harness will be replaced:</p>
      <ul class="replace">
        <li
          v-for="(text, name) in pending?.documents || {}"
          :key="name"
        >
          <code>{{ name }}</code>
          <span class="text-muted">
            {{ state?.documents[name] !== undefined ? `${ byteSize(state.documents[name]) } → ` : 'new, ' }}{{ typeof text === 'string' ? byteSize(text) : '?' }}
          </span>
        </li>
      </ul>
      <p class="text-muted">
        The current versions are kept (<code>.prev</code>); documents not in the file are not changed.
      </p>
    </ConfirmDialog>
  </div>
</template>

<style scoped>
  .state {
    max-width: 1000px;
  }

  .masthead {
    padding-bottom: 16px;
    margin-bottom: 16px;
  }

  .masthead h1 {
    display: flex;
    align-items: center;
    gap: 10px;
  }

  .masthead p {
    margin: 8px 0 0;
  }

  .section {
    padding: 16px 20px;
  }

  .docs {
    list-style: none;
    margin: 0 0 12px;
    padding: 0;
  }

  .docs li {
    padding: 8px 0;
  }

  .docs li + li {
    border-top: 1px solid var(--border);
  }

  .docs summary,
  .no-docs {
    display: flex;
    gap: 10px;
    align-items: center;
    box-sizing: content-box;
    height: 20px;
  }

  .docs summary {
    cursor: pointer;
  }

  .doc {
    margin: 8px 0 0;
    padding: 12px 14px;
    max-height: 360px;
    overflow: auto;
    background: var(--yaml-editor-bg);
    color: var(--body-text);
    font-size: 12.5px;
    line-height: 1.6;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }

  .actions {
    display: flex;
    align-items: center;
    gap: 10px;
  }

  .actions .btn {
    flex: none;
  }

  .saved {
    overflow: hidden;
    color: var(--success);
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .replace {
    margin: 8px 0;
    padding-left: 20px;
  }

  .replace li {
    display: flex;
    gap: 10px;
  }
</style>
