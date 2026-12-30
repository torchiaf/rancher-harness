<script setup lang="ts">
import { computed } from 'vue';
import PipelinePreview from './PipelinePreview.vue';
import { repoUrl, type DashboardConfig } from '../api.ts';

const props = defineProps<{ config: DashboardConfig }>();

/** The Target, Ref and Optional columns are there when a step has one. */
const hasTargets = computed(() => props.config.steps.some((s) => s.target));
const hasRefs = computed(() => [...props.config.steps, ...(props.config.builtins || [])].some((s) => harnessOf(props.config, s.agent)));
const hasOptional = computed(() => props.config.steps.some((s) => s.optional));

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
        <code>inputs</code> of the API. Every agent gets all of them. Those for sub-runs only are not in the form: another harness,
        that starts this one for a part of its own run, gives them.
      </p>
      <table
        v-if="config.inputs?.length"
        class="sortable-table"
      >
        <thead>
          <tr>
            <th>Key</th><th>Label</th><th>Type</th><th>Description</th><th class="flag">
              Required
            </th><th
              class="flag"
              title="Given by a harness that starts this one for a part of its own run: not in the New-run form"
            >
              Sub-runs only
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
            <td class="flag">
              <i
                v-if="i.form === false"
                class="icon-checkmark"
              />
            </td>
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
        <thead>
          <tr>
            <th>Step</th><th>Agent</th><th>Depends on</th>
            <th v-if="hasRefs">
              Ref
            </th>
            <th v-if="hasTargets">
              Target
            </th>
            <th>Requires</th>
            <th
              v-if="hasOptional"
              class="flag"
            >
              Optional
            </th><th class="flag">
              Enabled
            </th><th class="flag">
              Built-in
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
              title="The repository this step's work is for: its code, or its review"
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
            <td title="Turned off when one of these is turned off">
              {{ (s.requires || []).join(', ') || '–' }}
            </td>
            <td
              v-if="hasOptional"
              class="flag"
            >
              <i
                v-if="s.optional"
                class="icon-checkmark"
              />
            </td>
            <td
              class="flag"
              :title="`Default of ${ s.agent }'s Enabled setting (Agents page); a run can override it`"
            >
              <i
                v-if="config.enabled?.[s.id] !== false"
                class="icon-checkmark"
              />
            </td>
            <td />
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
            <td
              class="flag"
              :title="`Default of ${ s.agent }'s Enabled setting (Agents page); a run can override it`"
            >
              <i
                v-if="config.enabled?.[s.id] !== false"
                class="icon-checkmark"
              />
            </td>
            <td
              class="flag"
              title="A built-in step of the engine (the harness's builtins/ folder): every pipeline runs it, after its steps – passed or failed, and again after each rerun. It never changes the run's result."
            >
              <i class="icon-checkmark" />
            </td>
          </tr>
        </tbody>
      </table>
    </section>

    <PipelinePreview
      :key="config.name"
      :config="config"
    />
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
