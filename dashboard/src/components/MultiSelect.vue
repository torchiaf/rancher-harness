<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';

// A dropdown of checkboxes; v-model is the list of selected values. `down`: the menu opens below the field, not above it. `disabled`: this
// option cannot be changed here.
const props = defineProps<{ id: string; label: string; options: { value: string; label: string; title?: string; disabled?: boolean }[]; modelValue: string[]; down?: boolean }>();
const emit = defineEmits<{ 'update:modelValue': [value: string[]] }>();

const open = ref(false);
const root = ref<HTMLElement | null>(null);
const off = computed(() => props.options.filter((o) => !props.modelValue.includes(o.value)));
const summary = computed(() => {
  if (!off.value.length) {
    return `All (${ props.options.length })`;
  }
  if (off.value.length === props.options.length) {
    return 'None';
  }

  return `${ props.modelValue.length } of ${ props.options.length } – off: ${ off.value.map((o) => o.label).join(', ') }`;
});

function toggle(value: string, on: boolean): void {
  emit('update:modelValue', props.options.map((o) => o.value).filter((v) => (v === value ? on : props.modelValue.includes(v))));
}

const onOutside = (e: MouseEvent) => {
  if (open.value && !root.value?.contains(e.target as Node)) {
    open.value = false;
  }
};

onMounted(() => document.addEventListener('mousedown', onOutside));
onBeforeUnmount(() => document.removeEventListener('mousedown', onOutside));
</script>

<template>
  <div
    ref="root"
    class="multi-select"
    @keydown.esc.stop.prevent="open = false"
  >
    <button
      :id="id"
      type="button"
      class="labeled-input trigger"
      :aria-expanded="open"
      :data-testid="id"
      @click="open = !open"
    >
      <span
        class="label"
        data-match
      ><slot name="label">{{ label }}</slot></span>
      <span class="value">
        <span class="text">{{ summary }}</span>
        <i :class="open ? 'icon-chevron-up' : 'icon-chevron-down'" />
      </span>
    </button>
    <ul
      v-if="open"
      class="menu"
      :class="{ down }"
      role="listbox"
      aria-multiselectable="true"
    >
      <li
        v-for="o in options"
        :key="o.value"
      >
        <label
          :class="{ disabled: o.disabled }"
          :title="o.title"
        >
          <input
            type="checkbox"
            :checked="modelValue.includes(o.value)"
            :disabled="o.disabled"
            :data-testid="`${ id }-${ o.value }`"
            @change="toggle(o.value, ($event.target as HTMLInputElement).checked)"
          > {{ o.label }}
        </label>
      </li>
    </ul>
  </div>
</template>

<style scoped>
  .multi-select {
    position: relative;
  }

  .trigger {
    width: 100%;
    color: var(--input-text);
    font: inherit;
    text-align: left;
    cursor: pointer;
  }

  .label {
    color: var(--muted);
    font-size: 12px;
  }

  .value {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }

  .text {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .menu {
    position: absolute;
    z-index: 10;
    right: 0;
    bottom: calc(100% + 4px);
    left: 0;
    max-height: 260px;
    overflow: auto;
    margin: 0;
    padding: 6px 0;
    border: 1px solid var(--border);
    border-radius: var(--border-radius);
    background: var(--dropdown-bg);
    box-shadow: 0 4px 16px var(--shadow);
    list-style: none;
  }

  .menu.down {
    top: calc(100% + 4px);
    bottom: auto;
  }

  .menu label {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 12px;
    color: var(--input-text);
    cursor: pointer;
  }

  .menu label.disabled,
  .menu label.disabled input {
    color: var(--muted);
    cursor: not-allowed;
  }

  .menu label:hover {
    background: var(--sortable-table-hover-bg);
  }
</style>
