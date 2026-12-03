<script setup lang="ts">
import type { DashboardConfig } from '../api.ts';

defineProps<{ config: DashboardConfig }>();

const titleOf = (c: DashboardConfig, agent: string) => c.agents.find((a) => a.name === agent)?.title || agent;
</script>

<template>
  <div class="pipeline-view">
    <div class="masthead">
      <h1><i class="icon-fork" /> Pipeline</h1>
      <p class="text-muted">
        LangGraph pipeline <code>{{ config.name }}</code> for <code>{{ config.target?.repo }}</code>, from <code>harness.config.json</code>.
        Default runner <b>{{ config.runner }}</b> (available: {{ config.runners.join(', ') }}).
      </p>
    </div>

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
          <tr><th>Step</th><th>Agent</th><th>Depends on</th><th>Optional</th></tr>
        </thead>
        <tbody>
          <tr
            v-for="s in config.steps"
            :key="s.id"
          >
            <td><code>{{ s.id }}</code></td>
            <td><a :href="`#/agents/${ s.agent }`">{{ titleOf(config, s.agent) }}</a> <code class="text-muted">{{ s.agent }}</code></td>
            <td>{{ (s.dependsOn || []).join(', ') || '–' }}</td>
            <td>
              <i
                v-if="s.optional"
                class="icon-checkmark"
              />
            </td>
          </tr>
        </tbody>
      </table>
    </section>
  </div>
</template>

<style scoped>
.masthead { padding-bottom: 16px; margin-bottom: 16px; }
.masthead h1 { display: flex; align-items: center; gap: 10px; }
.masthead p { margin: 8px 0 0; }
.pipeline { padding: 16px; }
h3 { display: flex; align-items: center; gap: 8px; margin-bottom: 10px; }
.tags { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin: 8px 0; }
.sortable-table { width: 100%; margin-top: 12px; border-collapse: collapse; }
.sortable-table th { padding: 8px 10px; background: var(--sortable-table-header-bg); color: var(--muted); font-size: 12px; text-align: left; text-transform: uppercase; }
.sortable-table td { padding: 8px 10px; border-bottom: 1px solid var(--border); }
.sortable-table tr:hover td { background: var(--sortable-table-hover-bg); }
</style>
