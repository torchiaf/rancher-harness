<script setup lang="ts">
import { computed } from 'vue';
import BadgeState from './BadgeState.vue';
import LongText from './LongText.vue';
import {
  duration, isLongText, issueLabel, reposLabel, runLabel, type DashboardConfig, type RunState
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
const longTexts = computed(() => extraInputs.value.filter((x) => !x.url && isLongText(x.value)));
const shortTexts = computed(() => extraInputs.value.filter((x) => !x.url && !isLongText(x.value)));

const repos = computed(() => (props.run.repos?.length ? props.run.repos : [props.run.checkout.repo || props.run.checkout.path]));
// The checkout is where the agents work; the others are the targets of the steps.
const reposTitle = computed(() => {
  const { repo, path } = props.run.checkout;

  return repos.value.map((r) => `${ r === (repo || path) ? 'Checkout' : 'Target' }: ${ r }`).join('\n');
});

const now = useNow();
// Prompts replaced by reruns, oldest first (the header shows the current one).
const earlierPrompts = computed(() => (props.run.reruns || []).filter((r) => r.previousPrompt && r.previousPrompt !== r.prompt));
const promptHistory = computed(() => (earlierPrompts.value.length ? `Run prompt. Earlier prompts:\n${ earlierPrompts.value.map((r) => `• ${ r.previousPrompt } (replaced at rerun ${ r.pass })`).join('\n') }` : 'Run prompt, sent to every card'));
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
      <LongText
        v-if="run.inputs.notes"
        icon="icon-comment"
        label="Run prompt"
        hint="sent to every card"
        :text="run.inputs.notes"
        :title="promptHistory"
        :more="earlierPrompts.length > 0"
        testid="run-prompt"
      >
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
      </LongText>
      <LongText
        v-for="x in longTexts"
        :key="x.key"
        icon="icon-info"
        :label="x.name"
        named
        :text="x.value"
        testid="run-input-text"
      />
      <div class="meta">
        <span
          :title="`Run ID: ${ run.id }`"
          data-testid="run-id"
        ><i class="icon-pipeline" /> <code>{{ run.id }}</code></span>
        <span
          :title="`Runner: ${ run.runner }${ run.model ? `\nModel: ${ run.model }` : '' }`"
          data-testid="run-runner"
        ><i class="icon-terminal" /> {{ run.runner }}<template v-if="run.model"> · {{ run.model }}</template></span>
        <span
          :title="reposTitle"
          data-testid="run-repos"
        ><i class="icon-repository" /> <code>{{ reposLabel(repos) }}</code></span>
        <span
          v-for="x in shortTexts"
          :key="x.key"
          :title="`${ x.name }: ${ x.value }`"
          data-testid="run-input-short"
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
</style>
