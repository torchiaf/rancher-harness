<script setup lang="ts">
import { computed, ref } from 'vue';
import BadgeState from './BadgeState.vue';
import {
  duration, issueLabel, runLabel, type DashboardConfig, type RunState
} from '../api.ts';
import { useNow } from '../composables/useNow.ts';

const props = defineProps<{ run: RunState; inputs?: DashboardConfig['inputs'] }>();

// The inputs declared in the config that this run has; the issue is the title. Links (url, urls) are its subtitle: one to
// a GitHub issue or pull request shows which one it is (rancher-ai-ui#382), any other the label of its input.
const extraInputs = computed(() => (props.inputs || []).filter((d) => d.key !== 'issue').flatMap((d) => {
  const value = props.run.inputs[d.key];
  const values = Array.isArray(value) ? value : value ? [value] : [];

  return values.map((v, i) => ({
    key:    `${ d.key }-${ i }`,
    label:  d.label,
    name:   values.length > 1 ? `${ d.label } ${ i + 1 }` : d.label,
    ticket: issueLabel(v) !== v ? issueLabel(v) : '',
    value:  v,
    url:    d.type === 'urls' || d.type === 'url'
  }));
}));
const links = computed(() => extraInputs.value.filter((x) => x.url));
const texts = computed(() => extraInputs.value.filter((x) => !x.url));

const now = useNow();
// A long prompt is clamped to two lines in the header; "Show more" opens all of it, and the earlier ones, in a dialog.
const PROMPT_PREVIEW = 160;
const promptDialog = ref<HTMLDialogElement | null>(null);
// Prompts replaced by reruns, oldest first (the header shows the current one).
const earlierPrompts = computed(() => (props.run.reruns || []).filter((r) => r.previousPrompt && r.previousPrompt !== r.prompt));
const promptHistory = computed(() => (earlierPrompts.value.length ? `Run prompt. Earlier prompts:\n${ earlierPrompts.value.map((r) => `• ${ r.previousPrompt } (replaced at rerun ${ r.pass })`).join('\n') }` : 'Run prompt, sent to every card'));
const promptIsLong = computed(() => {
  const notes = props.run.inputs.notes || '';

  return notes.length > PROMPT_PREVIEW || notes.split('\n').length > 2 || earlierPrompts.value.length > 0;
});
const elapsed = computed(() => duration(props.run.startedAt, props.run.finishedAt, now.value));
// A rerun restarts the implement ⇄ test loop at iteration 1.
const iterations = computed(() => Array.from({ length: props.run.limits.maxIterations }, (_, i) => {
  const n = i + 1;
  const { iteration, status } = props.run;

  if (n < iteration) {
    return {
      n,
      state: 'used'
    };
  }
  if (n > iteration) {
    return {
      n,
      state: ''
    };
  }

  return {
    n,
    state: status === 'running' ? 'current' : status
  };
}));
</script>

<template>
  <div
    class="masthead"
    :class="{ 'with-banner': run.error }"
  >
    <div class="title">
      <h1>
        <i :class="run.inputs.issue ? 'icon-github' : 'icon-pipeline'" />
        <a
          v-if="run.inputs.issue"
          :href="run.inputs.issue"
          target="_blank"
          rel="noopener"
        >{{ runLabel(run) }}</a>
        <span v-else>{{ runLabel(run) }}</span>
        <BadgeState :state="run.status" />
      </h1>
      <div
        v-if="links.length"
        class="subtitle"
      >
        <a
          v-for="x in links"
          :key="x.key"
          :href="x.value"
          target="_blank"
          rel="noopener"
          :title="`${ x.label }: ${ x.value }`"
          data-testid="run-input-link"
        ><i :class="x.ticket ? 'icon-github' : 'icon-external-link'" /> {{ x.ticket || x.name }}</a>
      </div>
      <div class="meta">
        <span><i class="icon-pipeline" /> <code>{{ run.id }}</code></span>
        <span><i class="icon-terminal" /> {{ run.runner }}<template v-if="run.model"> · {{ run.model }}</template></span>
        <span><i class="icon-repository" /> <code>{{ run.target.repo || run.target.path }}</code></span>
        <div
          v-if="run.inputs.notes"
          class="prompt"
          :title="promptHistory"
          data-testid="run-prompt"
        >
          <i class="icon-comment" />
          <span class="prompt-text">{{ run.inputs.notes }}</span>
          <button
            v-if="promptIsLong"
            type="button"
            class="link-btn"
            data-testid="run-prompt-toggle"
            @click="promptDialog?.showModal()"
          >
            <i class="icon-document" /> <span class="link-label">Show more</span>
          </button>
        </div>
        <span
          v-for="x in texts"
          :key="x.key"
          :title="x.label"
        ><i class="icon-info" /> {{ x.value }}</span>
      </div>
    </div>

    <div class="side">
      <div class="status">
        <div class="elapsed">
          <i class="icon-history" /> {{ elapsed || '–' }}
        </div>
        <div class="iterations">
          <span
            v-if="run.reruns?.length"
            class="tag"
            :title="`Restarted ${ run.reruns.length } time(s); latest from ${ run.reruns.at(-1)!.from }`"
          ><i class="icon-refresh" />&nbsp;rerun {{ run.reruns.length }}</span>
          <span class="text-muted">Iterations</span>
          <span
            v-for="it in iterations"
            :key="it.n"
            class="iter"
            :class="it.state"
            :title="`iteration ${ it.n }`"
          >{{ it.n }}</span>
        </div>
      </div>
    </div>

    <div
      v-if="run.error"
      class="banner error"
    >
      <i class="icon-error" /> {{ run.error }}
    </div>
    <dialog
      ref="promptDialog"
      class="prompt-dialog"
      data-testid="run-prompt-dialog"
      @click.self="promptDialog?.close()"
    >
      <template v-if="run.inputs.notes">
        <header>
          <h2><i class="icon-comment" /> Run prompt <span class="text-muted">sent to every card</span></h2>
          <button
            type="button"
            class="btn btn-sm role-link"
            title="Close"
            @click="promptDialog?.close()"
          >
            <i class="icon-close" />
          </button>
        </header>
        <pre>{{ run.inputs.notes }}</pre>
        <template v-if="earlierPrompts.length">
          <h3>Earlier prompts, replaced by reruns</h3>
          <template
            v-for="r in earlierPrompts"
            :key="r.pass"
          >
            <p class="earlier text-muted">
              Until rerun {{ r.pass }}
            </p>
            <pre>{{ r.previousPrompt }}</pre>
          </template>
        </template>
      </template>
    </dialog>
  </div>
</template>

<style scoped>
  .masthead {
    display: grid;
    grid-template-columns: 1fr auto;
    gap: 12px 16px;
    padding-bottom: 16px;
    border-bottom: 0 solid var(--border);
  }

  h1 {
    display: flex;
    align-items: center;
    gap: 12px;
    flex-wrap: wrap;
  }

  h1 a {
    color: var(--body-text);
  }

  .subtitle {
    display: flex;
    flex-wrap: wrap;
    gap: 6px 20px;
    margin-top: 6px;
    font-size: 15px;
  }

  .subtitle a {
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }

  .meta {
    display: flex;
    flex-wrap: wrap;
    gap: 6px 20px;
    margin-top: 8px;
    color: var(--muted);
    font-size: 13px;
  }

  .meta span {
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }

  /* The run prompt takes its own line, clamped to two lines; the whole of it is in the dialog. */
  .meta .prompt {
    display: flex;
    flex-basis: 100%;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }

  .meta .prompt-text {
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    flex: 0 1 auto;
    min-width: 0;
    overflow: hidden;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }

  /* Like the SKILL.md link of the agent cards. */
  .meta .link-btn {
    display: flex;
    flex: none;
    align-items: center;
    align-self: flex-end;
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

  .meta .link-btn:hover .link-label {
    text-decoration: underline;
  }

  .banner {
    grid-column: 1 / -1;
    margin: 0;
  }

  .masthead.with-banner {
    padding-bottom: 0;
  }

  .side {
    display: flex;
    align-items: center;
    gap: 20px;
  }

  .status {
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 10px;
  }

  .elapsed {
    display: flex;
    align-items: center;
    gap: 8px;
    font-family: var(--title-font-family);
    font-size: 24px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
  }

  .iterations {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 12px;
  }

  .iter {
    display: grid;
    place-items: center;
    width: 26px;
    height: 26px;
    border: 2px solid var(--border);
    border-radius: 50%;
    color: var(--muted);
    font-size: 12px;
    font-weight: 700;
  }

  .iter.used {
    border-color: var(--warning);
    color: var(--body-text);
  }

  .iter.current {
    border-color: var(--primary);
    color: var(--primary);
    box-shadow: 0 0 0 3px var(--tertiary);
  }

  .iter.passed {
    border-color: var(--success);
    background: var(--success);
    color: #fff;
  }

  .iter.failed,
  .iter.cancelled {
    border-color: var(--error);
    color: var(--error);
  }

  .icon-error {
    margin-right: 4px;
  }

  /* Like the SKILL.md dialog of the Agents page. */
  .prompt-dialog {
    width: min(960px, 94vw);
    max-height: 88vh;
    padding: 0;
    border: 1px solid var(--border);
    border-radius: var(--border-radius);
    background: var(--modal-bg);
    color: var(--body-text);
    box-shadow: 0 8px 32px var(--shadow);
  }

  .prompt-dialog::backdrop {
    background: var(--overlay-bg);
  }

  .prompt-dialog[open] {
    display: flex;
    flex-direction: column;
  }

  .prompt-dialog header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 14px 20px;
    border-bottom: 1px solid var(--border);
  }

  .prompt-dialog h2 {
    display: flex;
    align-items: center;
    gap: 10px;
    margin: 0;
    font-size: 16px;
  }

  .prompt-dialog h3 {
    margin: 0;
    padding: 14px 20px 8px;
    border-top: 1px solid var(--border);
    color: var(--muted);
    font-size: 13px;
  }

  .prompt-dialog .earlier {
    margin: 0;
    padding: 0 20px 6px;
    font-size: 12px;
  }

  /* Same as the SKILL.md dialog's content. */
  .prompt-dialog pre {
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
