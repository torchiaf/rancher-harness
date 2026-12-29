<script setup lang="ts">
import { computed } from 'vue';
import type { DashboardConfig, InterruptMode } from '../api.ts';

/** `agents`: those of the pipeline – only one that starts runs of other harnesses has somebody but the user to ask. */
const props = defineProps<{ id: string; agents: DashboardConfig['agents'] }>();
const mode = defineModel<InterruptMode>({ required: true });

defineOptions({ inheritAttrs: false });

const MODES: { value: InterruptMode; label: string; help: string }[] = [
  {
    value: 'off',
    label: 'Off',
    help:  'The agents ask nobody: they decide by themselves.'
  },
  {
    value: 'agents',
    label: 'Agents',
    help:  'The harnesses that work on this can ask each other, never you.'
  },
  {
    value: 'all',
    label: 'All',
    help:  'The agents can ask you questions in the chat, and the run waits for your reply.'
  }
];
const modes = computed(() => MODES.filter((m) => m.value !== 'agents' || mode.value === 'agents' || props.agents.some((a) => a.type === 'harness')));
const help = computed(() => MODES.find((m) => m.value === mode.value)?.help);
</script>

<template>
  <select
    :id="id"
    v-model="mode"
    v-bind="$attrs"
  >
    <option
      v-for="m in modes"
      :key="m.value"
      :value="m.value"
    >
      {{ m.label }}
    </option>
  </select>
  <span class="text-muted help">{{ help }}</span>
</template>

<style scoped>
  .help {
    font-size: 12px;
  }
</style>
