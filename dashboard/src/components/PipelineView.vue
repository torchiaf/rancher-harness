<script setup lang="ts">
import { computed, ref } from 'vue';
import PipelinePreview from './PipelinePreview.vue';
import { repoUrl, type DashboardConfig } from '../api.ts';

const props = defineProps<{ config: DashboardConfig }>();

// A column that no row uses is hidden; the `+n` at the end of the header names it.
const hasTargets = computed(() => props.config.steps.some((s) => s.target));
const hasRefs = computed(() => [...props.config.steps, ...(props.config.builtins || [])].some((s) => harnessOf(props.config, s.agent)));
const hasOptional = computed(() => props.config.steps.some((s) => s.optional));

const hasSubRunsOnly = computed(() => !!props.config.inputs?.some((i) => i.form === false));
const hiddenIn = (columns: Record<string, boolean>) => Object.keys(columns).filter((name) => !columns[name]);
const hiddenInputs = computed(() => hiddenIn({ 'Sub-runs only': hasSubRunsOnly.value }));
const hiddenSteps = computed(() => hiddenIn({
  Ref:      hasRefs.value,
  Target:   hasTargets.value,
  Optional: hasOptional.value
}));

/** The tooltip (`data-tip`) of what is pointed at or has the focus in a header, below it. It is ours: that of a `title` comes after a second. */
const tip = ref<{ text: string; x: number; y: number } | null>(null);

function showTip({ target }: Event): void {
  const element = (target as HTMLElement).closest<HTMLElement>('[data-tip]');
  const { left, bottom } = element?.getBoundingClientRect() || {
    left:   0,
    bottom: 0
  };

  tip.value = element ? {
    text: element.dataset.tip!,
    x:    left,
    y:    bottom
  } : null;
}

const agentOf = (c: DashboardConfig, name: string) => c.agents.find((a) => a.name === name);
const titleOf = (c: DashboardConfig, name: string) => agentOf(c, name)?.title || name;
/** The harness an agent stands for: the one it is named after. */
const harnessOf = (c: DashboardConfig, name: string) => (agentOf(c, name)?.type === 'harness' ? name : '');
</script>

<template>
  <div class="pipeline-view">
    <div class="masthead">
      <h1><i class="icon-fork" /> Pipeline</h1>
      <p class="text-muted">
        LangGraph pipeline <code>{{ config.name }}</code>, from <code>harness.config.json</code>.
        Default runner <b>{{ config.runner }}</b> (available: {{ config.runners.join(', ') }}).
      </p>
    </div>

    <section
      class="box pipeline"
      data-testid="pipeline-inputs"
    >
      <h3><i class="icon-edit" /> Inputs</h3>
      <p class="text-muted">
        The run inputs (<code>inputs</code>): the fields of the New-run form, <code>--input key=value</code> of the CLI and
        <code>inputs</code> of the API. Every agent gets all of them.
        <template v-if="hasSubRunsOnly">
          Those for sub-runs only are not in the form: another harness, that starts this one for a part of its own run, gives them.
        </template>
      </p>
      <table
        v-if="config.inputs?.length"
        class="sortable-table"
      >
        <thead
          data-testid="pipeline-inputs-head"
          @mouseover="showTip"
          @mouseleave="tip = null"
          @focusin="showTip"
          @focusout="tip = null"
        >
          <tr>
            <th>Key</th><th>Label</th><th>Type</th><th>Description</th><th class="flag">
              Required
            </th><th
              v-if="hasSubRunsOnly"
              class="flag"
              data-tip="Given by a harness that starts this one for a part of its own run: not in the New-run form"
            >
              Sub-runs only
            </th>
            <th
              v-if="hiddenInputs.length"
              class="more"
            >
              <button
                type="button"
                :data-tip="`Empty columns: ${ hiddenInputs.join(', ') }`"
                :aria-label="`Empty columns, not shown: ${ hiddenInputs.join(', ') }`"
              >
                +{{ hiddenInputs.length }}
              </button>
            </th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="i in config.inputs"
            :key="i.key"
          >
            <td><code>{{ i.key }}</code></td>
            <td>{{ i.label }}</td>
            <td><code class="text-muted">{{ i.type }}</code></td>
            <td class="text-muted">
              {{ i.help || '–' }}<template v-if="i.placeholder">
                <br><small>e.g. {{ i.placeholder }}</small>
              </template>
            </td>
            <td class="flag">
              <i
                v-if="i.required"
                class="icon-checkmark"
              />
            </td>
            <td
              v-if="hasSubRunsOnly"
              class="flag"
            >
              <i
                v-if="i.form === false"
                class="icon-checkmark"
              />
            </td>
            <td v-if="hiddenInputs.length" />
          </tr>
        </tbody>
      </table>
      <p
        v-else
        class="text-muted"
      >
        No inputs declared: runs only take a prompt.
      </p>
    </section>

    <section class="box pipeline">
      <h3><i class="icon-list-flat" /> Steps</h3>
      <div class="tags">
        <span
          v-for="(v, k) in config.limits"
          :key="k"
          class="tag outline"
        >{{ k }}: {{ v }}</span>
        <span
          v-if="config.loop"
          class="tag"
        >↻ {{ config.loop.from }} → {{ config.loop.to }} until {{ config.loop.until.field }} = {{ config.loop.until.equals }}</span>
      </div>
      <table class="sortable-table">
        <thead
          data-testid="pipeline-steps-head"
          @mouseover="showTip"
          @mouseleave="tip = null"
          @focusin="showTip"
          @focusout="tip = null"
        >
          <tr>
            <th>Step</th><th>Agent</th><th data-tip="The step starts when these are done, and gets their results">
              Depends on
            </th>
            <th
              v-if="hasRefs"
              data-tip="The harness that does the work of the step, in a run of its own"
            >
              Ref
            </th>
            <th
              v-if="hasTargets"
              data-tip="The repository the step's work is for: its code, or its review"
            >
              Target
            </th>
            <th data-tip="The step is turned off when one of these is turned off">
              Requires
            </th>
            <th
              v-if="hasOptional"
              class="flag"
              data-tip="The run goes on if the step fails"
            >
              Optional
            </th><th
              class="flag"
              data-tip="Runs by default: the Enabled setting of its agent (Agents page). A run can override it"
            >
              Enabled
            </th><th
              class="flag"
              data-tip="A step of the engine: every pipeline runs it at the end, passed or failed. It never changes the run's result"
            >
              Built-in
            </th>
            <th
              v-if="hiddenSteps.length"
              class="more"
            >
              <button
                type="button"
                :data-tip="`Empty columns: ${ hiddenSteps.join(', ') }`"
                :aria-label="`Empty columns, not shown: ${ hiddenSteps.join(', ') }`"
              >
                +{{ hiddenSteps.length }}
              </button>
            </th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="s in config.steps"
            :key="s.id"
          >
            <td><code>{{ s.id }}</code></td>
            <td><a :href="`#/agents/${ s.agent }`">{{ titleOf(config, s.agent) }}</a> <code class="text-muted">{{ s.agent }}</code></td>
            <td>{{ (s.dependsOn || []).join(', ') || '–' }}</td>
            <td v-if="hasRefs">
              {{ harnessOf(config, s.agent) }}
            </td>
            <td
              v-if="hasTargets"
              :data-testid="`pipeline-target-${ s.id }`"
            >
              <a
                v-if="s.target && repoUrl(s.target)"
                :href="repoUrl(s.target)"
                target="_blank"
                rel="noopener"
              >{{ s.target }}</a>
              <template v-else>
                {{ s.target }}
              </template>
            </td>
            <td>{{ (s.requires || []).join(', ') || '–' }}</td>
            <td
              v-if="hasOptional"
              class="flag"
            >
              <i
                v-if="s.optional"
                class="icon-checkmark"
              />
            </td>
            <td class="flag">
              <i
                v-if="config.enabled?.[s.id] !== false"
                class="icon-checkmark"
              />
            </td>
            <td />
            <td v-if="hiddenSteps.length" />
          </tr>
          <tr
            v-for="s in config.builtins || []"
            :key="s.id"
            class="builtin"
            :data-testid="`pipeline-builtin-${ s.id }`"
          >
            <td><code>{{ s.id }}</code></td>
            <td><a :href="`#/agents/${ s.agent }`">{{ titleOf(config, s.agent) }}</a> <code class="text-muted">{{ s.agent }}</code></td>
            <td class="text-muted">
              {{ s.phase === 'after' ? 'after the pipeline' : s.phase }}<template v-if="s.state">
                · keeps <code>{{ s.state }}</code>{{ s.shares === 'steps' ? ', shared with every step' : '' }}
              </template>
            </td>
            <td v-if="hasRefs">
              {{ harnessOf(config, s.agent) }}
            </td>
            <td v-if="hasTargets" />
            <td>–</td>
            <td v-if="hasOptional" />
            <td class="flag">
              <i
                v-if="config.enabled?.[s.id] !== false"
                class="icon-checkmark"
              />
            </td>
            <td class="flag">
              <i class="icon-checkmark" />
            </td>
            <td v-if="hiddenSteps.length" />
          </tr>
        </tbody>
      </table>
    </section>

    <PipelinePreview
      :key="config.name"
      :config="config"
    />

    <div
      v-if="tip"
      :key="tip.text"
      class="tip"
      role="tooltip"
      :style="{ '--tip-x': `${ tip.x }px`, top: `${ tip.y + 2 }px` }"
    >
      <span>{{ tip.text }}</span>
    </div>
  </div>
</template>

<style scoped>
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

  .pipeline {
    padding: 16px;
  }

  .box + .box {
    margin-top: 16px;
  }

  h3 {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-bottom: 10px;
  }

  .tags {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    margin: 8px 0;
  }

  /* In a narrow window the table scrolls in its box. */
  .box:has(> .sortable-table) {
    overflow-x: auto;
  }

  .sortable-table {
    width: 100%;
    margin-top: 12px;
    border-collapse: collapse;
  }

  .sortable-table th {
    white-space: nowrap;
    padding: 8px 10px;
    background: var(--sortable-table-header-bg);
    color: var(--muted);
    font-size: 12px;
    text-align: left;
    text-transform: uppercase;
  }

  .sortable-table td {
    padding: 8px 10px;
    border-bottom: 1px solid var(--border);
  }

  /* Looks as the browser's. The space before it is as wide as its header is far from the left, less when the text would not fit. */
  .tip {
    position: fixed;
    z-index: 20;
    right: 4px;
    left: 4px;
    display: flex;
    pointer-events: none;
    animation: tip 0.1s 0.1s both;
  }

  .tip::before {
    content: "";
    flex: 0 1 var(--tip-x);
  }

  .tip span {
    flex: 0 0 auto;
    max-width: 100%;
    padding: 4px 7px;
    border: 1px solid #fff;
    background: #000;
    color: #fff;
    font: 14px system-ui, sans-serif;
  }

  @keyframes tip {
    from {
      opacity: 0;
    }
  }

  .sortable-table .more {
    width: 1%;
    padding: 4px 8px;
  }

  .more button {
    padding: 1px 6px;
    border: 1px solid var(--border);
    border-radius: var(--border-radius);
    background: none;
    color: var(--muted);
    font: inherit;
    font-weight: 400;
    cursor: default;
  }

  .more button:focus-visible {
    outline: 0;
    border-color: var(--muted);
    color: var(--body-text);
  }

  .sortable-table .flag {
    text-align: center;
  }

  .sortable-table tbody tr:last-child td {
    border-bottom: 0;
  }

  .sortable-table tr:hover td {
    background: var(--sortable-table-hover-bg);
  }
</style>
