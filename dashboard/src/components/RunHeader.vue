<script setup lang="ts">
import { computed } from 'vue';
import BadgeState from './BadgeState.vue';
import { duration, runLabel, type DashboardConfig, type RunState } from '../api.ts';
import { useNow } from '../composables/useNow.ts';

const props = defineProps<{ run: RunState; inputs?: DashboardConfig['inputs'] }>();

// The inputs declared in the config that this run has, as links (url, urls) or text; the issue is the title.
const extraInputs = computed(() => (props.inputs || []).filter((d) => d.key !== 'issue').flatMap((d) => {
  const value = props.run.inputs[d.key];
  const values = Array.isArray(value) ? value : value ? [value] : [];

  return values.map((v, i) => ({
    key:   `${ d.key }-${ i }`,
    label: values.length > 1 ? `${ d.label } ${ i + 1 }` : d.label,
    value: v,
    url:   d.type === 'urls' || d.type === 'url'
  }));
}));

const now = useNow();
// Prompts replaced by reruns, oldest first (the header shows the current one).
const promptHistory = computed(() => {
  const earlier = (props.run.reruns || []).filter((r) => r.previousPrompt && r.previousPrompt !== r.prompt).map((r) => `• ${ r.previousPrompt } (replaced at rerun ${ r.pass })`);

  return earlier.length ? `Run prompt. Earlier prompts:\n${ earlier.join('\n') }` : 'Run prompt, sent to every card';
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
      <div class="meta">
        <span><i class="icon-pipeline" /> <code>{{ run.id }}</code></span>
        <span><i class="icon-terminal" /> {{ run.runner }}<template v-if="run.model"> · {{ run.model }}</template></span>
        <span><i class="icon-repository" /> <code>{{ run.target.repo || run.target.path }}</code></span>
        <span
          v-if="run.inputs.notes"
          :title="promptHistory"
        ><i class="icon-comment" /> {{ run.inputs.notes }}</span>
        <template
          v-for="x in extraInputs"
          :key="x.key"
        >
          <a
            v-if="x.url"
            :href="x.value"
            target="_blank"
            rel="noopener"
            :title="x.value"
            data-testid="run-input-link"
          ><i class="icon-external-link" /> {{ x.label }}</a>
          <span
            v-else
            :title="x.label"
          ><i class="icon-info" /> {{ x.value }}</span>
        </template>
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

  .meta {
    display: flex;
    flex-wrap: wrap;
    gap: 6px 20px;
    margin-top: 8px;
    color: var(--muted);
    font-size: 13px;
  }

  .meta span,
  .meta a {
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
