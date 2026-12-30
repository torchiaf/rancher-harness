<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import MultiSelect from './MultiSelect.vue';
import {
  api, stepsOn, stepsSetting, type EnvView, type HarnessStep
} from '../api.ts';

// v-model semantics: undefined = unchanged, string = new value, null = remove.
const props = defineProps<{ field: EnvView; modelValue: string | null | undefined }>();
const emit = defineEmits<{ 'update:modelValue': [value: string | null | undefined] }>();

const reveal = ref(false);
const removed = computed(() => props.modelValue === null);
const current = computed(() => (props.modelValue ?? (props.field.secret ? '' : props.field.value ?? '')));
const placeholder = computed(() => {
  if (removed.value) {
    return 'will be removed on save';
  }
  if (props.field.secret && props.field.set) {
    return `saved ${ props.field.hint } – type to replace`;
  }

  return props.field.secret ? 'not set' : '';
});

// A boolean setting is a checkbox: unset means its default.
const checked = computed(() => /^(true|1|yes|on)$/i.test(String(props.modelValue ?? props.field.value ?? props.field.default ?? '')));

// The steps of another harness are a list to choose from; while that harness does not answer, a text.
const steps = ref<HarnessStep[] | null>(null);
const stepsError = ref('');
const stepOptions = computed(() => (steps.value || []).map((s) => ({
  value:    s.id,
  label:    s.title,
  title:    s.fixed ? `Always ${ s.enabled ? 'on' : 'off' } in the runs started from here` : s.id,
  disabled: s.fixed || props.field.fromEnvironment
})));
const selectedSteps = computed({
  get: () => stepsOn(steps.value || [], (props.modelValue === undefined ? props.field.value : props.modelValue) || ''),
  set: (on) => {
    const value = stepsSetting(steps.value || [], on);

    emit('update:modelValue', value === (props.field.value ?? '') ? undefined : value);
  }
});

async function loadSteps(): Promise<void> {
  stepsError.value = '';
  try {
    steps.value = await api.harnessSteps(props.field.key);
  } catch (e) {
    stepsError.value = (e as Error).message;
  }
}

onMounted(() => props.field.type === 'steps' && loadSteps());

function onToggle(e: Event): void {
  const value = String((e.target as HTMLInputElement).checked);

  emit('update:modelValue', value === (props.field.value ?? props.field.default) ? undefined : value);
}

function onInput(e: Event): void {
  const value = (e.target as HTMLInputElement).value;

  // Typing the original non-secret value back means "unchanged".
  emit('update:modelValue', !props.field.secret && value === (props.field.value ?? '') ? undefined : value);
}
</script>

<template>
  <div class="env-field">
    <MultiSelect
      v-if="steps"
      :id="`env-${ field.key }`"
      v-model="selectedSteps"
      :label="field.label"
      :options="stepOptions"
    >
      <template #label>
        {{ field.label }} <code class="key">{{ field.key }}</code>
        <span
          v-if="field.fromEnvironment"
          class="tag outline"
          title="Set by a variable of the shell that started the harness: it cannot be changed here"
        ><i class="icon-terminal" />&nbsp;from shell</span>
      </template>
    </MultiSelect>
    <div
      v-else
      class="labeled-input"
      :class="{ removed }"
    >
      <label :for="`env-${ field.key }`">
        <span data-match>{{ field.label }}</span> <code data-match>{{ field.key }}</code>
        <span
          v-if="field.required && !field.set && !modelValue"
          class="tag outline required"
          title="Required: the agent's steps are blocked until it is set"
        >required</span>
        <span
          v-if="field.fromEnvironment"
          class="tag outline"
          title="Set by a variable of the shell that started the harness: a change here has no effect"
        ><i class="icon-terminal" />&nbsp;from shell</span>
      </label>
      <label
        v-if="field.type === 'boolean'"
        class="checkbox"
      >
        <input
          :id="`env-${ field.key }`"
          type="checkbox"
          :checked="checked"
          :disabled="field.fromEnvironment"
          :data-testid="`env-${ field.key }`"
          @change="onToggle"
        > {{ checked ? 'on' : 'off' }}<span
          v-if="!field.set && modelValue === undefined"
          class="text-muted"
        >&nbsp;(default)</span>
      </label>
      <input
        v-else
        :id="`env-${ field.key }`"
        :type="field.secret && !reveal ? 'password' : 'text'"
        :value="current"
        :placeholder="placeholder"
        :data-testid="`env-${ field.key }`"
        autocomplete="off"
        spellcheck="false"
        @input="onInput"
      >
    </div>
    <div class="actions">
      <button
        v-if="field.secret"
        type="button"
        class="btn btn-sm role-link"
        :title="reveal ? 'Hide' : 'Show what you typed'"
        @click="reveal = !reveal"
      >
        <i :class="reveal ? 'icon-hide' : 'icon-show'" />
      </button>
      <button
        v-if="field.set || modelValue"
        type="button"
        class="btn btn-sm role-link"
        title="Remove"
        :data-testid="`env-clear-${ field.key }`"
        @click="emit('update:modelValue', removed ? undefined : null)"
      >
        <i :class="removed ? 'icon-refresh' : 'icon-trash'" />
      </button>
    </div>
    <p class="help text-muted">
      {{ field.help }}
    </p>
    <p
      v-if="stepsError"
      class="help text-muted"
      :data-testid="`env-error-${ field.key }`"
    >
      <i class="icon-warning" /> No list to choose from: {{ stepsError }}. Write <code>&lt;step&gt;=on</code> or <code>&lt;step&gt;=off</code>, separated by commas, or
      <button
        type="button"
        class="link"
        @click="loadSteps"
      >
        try again
      </button>.
    </p>
  </div>
</template>

<style scoped>
  .env-field {
    display: grid;
    grid-template-columns: 1fr auto;
    gap: 4px 6px;
    align-items: center;
  }

  .labeled-input label {
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .key {
    margin-left: 3px;
  }

  /* It opens above the field, inside the dialog. */
  .env-field :deep(.menu) {
    max-height: 240px;
  }

  .labeled-input.removed input {
    text-decoration: line-through;
  }

  .actions {
    display: flex;
  }

  .required {
    color: var(--warning);
    border-color: var(--warning);
  }

  .help {
    grid-column: 1 / -1;
    margin: 0;
    font-size: 12px;
  }

  .link {
    padding: 0;
    border: 0;
    background: none;
    font: inherit;
    cursor: pointer;
  }

  .link:hover {
    text-decoration: underline;
  }
</style>
