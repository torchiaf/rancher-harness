<script setup lang="ts">
import { useTheme, type ThemePref } from '../composables/useTheme.ts';

const { pref } = useTheme();
const select = (value: ThemePref) => {
  pref.value = value;
};
const options: { value: ThemePref; icon: string; label: string }[] = [
  {
    value: 'light',
    icon:  'icon-dot-open',
    label: 'Light'
  },
  {
    value: 'auto',
    icon:  'icon-dot-half',
    label: 'Auto (system)'
  },
  {
    value: 'dark',
    icon:  'icon-dot',
    label: 'Dark'
  }
];
</script>

<template>
  <div
    class="theme-toggle"
    role="radiogroup"
    aria-label="Theme"
  >
    <button
      v-for="o in options"
      :key="o.value"
      type="button"
      role="radio"
      :aria-checked="pref === o.value"
      :title="o.label"
      :class="{ active: pref === o.value }"
      @click="select(o.value)"
    >
      <i :class="o.icon" />
      <span>{{ o.value }}</span>
    </button>
  </div>
</template>

<style scoped>
  .theme-toggle {
    display: inline-flex;
    border: 1px solid var(--border);
    border-radius: var(--border-radius);
    overflow: hidden;
  }

  button {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 6px 10px;
    border: 0;
    background: transparent;
    color: var(--muted);
    font: inherit;
    font-size: 12px;
    text-transform: capitalize;
    cursor: pointer;
  }

  button + button {
    border-left: 1px solid var(--border);
  }

  button:hover {
    color: var(--body-text);
    background: var(--nav-hover);
  }

  button.active {
    background: var(--tertiary);
    color: var(--on-tertiary);
    font-weight: 700;
  }
</style>
