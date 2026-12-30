<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue';
import InterruptModeSelect from './InterruptModeSelect.vue';
import MultiSelect from './MultiSelect.vue';
import PromptField, { type AttachmentDraft } from './PromptField.vue';
import { api, type DashboardConfig, type InterruptMode, type RunState } from '../api.ts';

// `from`: a run to start again – the form starts with its inputs, prompt, runner, iterations and agents.
const props = defineProps<{ open: boolean; config: DashboardConfig; from?: RunState | null }>();
const emit = defineEmits<{ close: []; created: [id: string] }>();

const dialog = ref<HTMLDialogElement | null>(null);
const error = ref('');
const busy = ref(false);
const form = reactive({
  notes:           '',
  runner:          '',
  maxIterations:   3,
  interruptMode: 'off' as InterruptMode,
  checkout:        ''
});
const attachments = ref<AttachmentDraft[]>([]);
const fields = computed(() => (props.config.inputs || []).filter((d) => d.form !== false));
// Their values, by key.
const extra = reactive<Record<string, string>>({});
// The inputs of `from` that are not in the form: the new run gets them as they are.
const kept = computed(() => (props.config.inputs || []).filter((d) => d.form === false && props.from?.inputs[d.key]?.length));
// Steps to run, by step id: their default (Agents page) until changed here.
const enabled = reactive<Record<string, boolean>>({});
const titleOf = (agent: string) => props.config.agents.find((a) => a.name === agent)?.title || agent;
// The steps a run can turn on or off: the pipeline's and the built-in ones.
const allSteps = computed(() => [...props.config.steps, ...props.config.builtins || []]);
const selectedSteps = computed({
  get: () => allSteps.value.filter((s) => enabled[s.id]).map((s) => s.id),
  set: (ids: string[]) => {
    for (const s of allSteps.value) {
      enabled[s.id] = ids.includes(s.id);
    }
  }
});

watch(() => props.open, (open) => {
  if (open) {
    const from = props.from;

    Object.assign(form, {
      notes:           '',
      runner:          props.config.runner,
      maxIterations:   props.config.limits?.maxIterations ?? 3,
      interruptMode: props.config.interruptMode
    });
    attachments.value = [];
    for (const k of Object.keys(extra)) {
      delete extra[k];
    }
    for (const s of allSteps.value) {
      enabled[s.id] = props.config.enabled?.[s.id] ?? true;
    }
    if (from) {
      Object.assign(form, {
        notes:           from.inputs.notes || '',
        runner:          props.config.runners.includes(from.runner) ? from.runner : form.runner,
        maxIterations:   from.limits.maxIterations,
        interruptMode: from.interruptMode ?? 'off'
      });
      for (const d of fields.value) {
        const v = from.inputs[d.key];

        if (v?.length) {
          extra[d.key] = Array.isArray(v) ? v.join('\n') : v;
        }
      }
      for (const s of allSteps.value) {
        const st = from.steps[s.id] || from.builtins?.[s.id];

        if (st) {
          enabled[s.id] = !st.disabled;
        }
      }
    }
    error.value = '';
    dialog.value?.showModal();
  } else {
    dialog.value?.close();
  }
});

async function submit(): Promise<void> {
  busy.value = true;
  error.value = '';
  try {
    const { id } = await api.startRun({
      notes:         form.notes.trim() || undefined,
      attachments:   attachments.value.length ? attachments.value.map(({ name, type, content }) => ({
        name,
        type,
        content
      })) : undefined,
      inputs:          {
        ...Object.fromEntries(kept.value.map((d) => [d.key, props.from!.inputs[d.key]!])),
        ...Object.fromEntries(Object.entries(extra).filter(([, v]) => v.trim()))
      },
      enabled:         { ...enabled },
      runner:          form.runner,
      maxIterations:   Number(form.maxIterations),
      interruptMode: form.interruptMode,
      checkout:        form.checkout.trim() || undefined
    });

    Object.assign(form, {
      notes:    '',
      checkout: ''
    });
    attachments.value = [];
    for (const k of Object.keys(extra)) {
      delete extra[k];
    }
    emit('created', id);
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <dialog
    ref="dialog"
    class="modal"
    @close="$emit('close')"
  >
    <form @submit.prevent="submit">
      <h2><i :class="from ? 'icon-refresh' : 'icon-play'" /> {{ from ? 'Rerun' : 'New run' }}</h2>
      <p class="text-muted">
        The orchestrator runs the agent pipeline with these inputs; every agent gets all of them.
      </p>

      <div
        v-for="d in fields"
        :key="d.key"
        class="labeled-input"
      >
        <label :for="`nr-in-${ d.key }`">{{ d.label }} <span
          v-if="d.required"
          class="required"
        >*</span></label>
        <textarea
          v-if="d.type === 'urls' || d.type === 'list'"
          :id="`nr-in-${ d.key }`"
          v-model="extra[d.key]"
          rows="2"
          spellcheck="false"
          :placeholder="d.placeholder || 'one per line'"
          :title="d.help"
          :required="d.required"
          :data-testid="`new-run-input-${ d.key }`"
        />
        <input
          v-else
          :id="`nr-in-${ d.key }`"
          v-model="extra[d.key]"
          :type="d.type === 'url' ? 'url' : 'text'"
          :required="d.required"
          :placeholder="d.placeholder"
          :title="d.help"
          :data-testid="`new-run-input-${ d.key }`"
        >
      </div>
      <p
        v-if="kept.length"
        class="text-muted"
        data-testid="new-run-kept"
      >
        Kept from that run, as the harness that started it set them: {{ kept.map((d) => d.label).join(', ') }}.
      </p>
      <PromptField
        id="nr-notes"
        v-model="form.notes"
        v-model:attachments="attachments"
        label="Prompt"
        :rows="2"
        placeholder="Anything the agents should know or do in this run"
      />
      <div class="row">
        <div class="labeled-input">
          <label for="nr-runner">Runner</label>
          <select
            id="nr-runner"
            v-model="form.runner"
          >
            <option
              v-for="r in config.runners"
              :key="r"
              :value="r"
            >
              {{ r }}
            </option>
          </select>
        </div>
        <div class="labeled-input">
          <label for="nr-max">Max iterations</label>
          <input
            id="nr-max"
            v-model.number="form.maxIterations"
            type="number"
            min="1"
            max="10"
          >
        </div>
      </div>
      <div
        v-if="config.checkout && !config.workspaces"
        class="labeled-input"
      >
        <label for="nr-checkout">Checkout path (defaults to config)</label>
        <input
          id="nr-checkout"
          v-model="form.checkout"
          :placeholder="config.checkout?.path"
        >
      </div>

      <MultiSelect
        id="new-run-steps"
        v-model="selectedSteps"
        label="Agents"
        :options="allSteps.map((s) => ({ value: s.id, label: titleOf(s.agent), title: `${ s.id } · ${ s.agent }${ 'phase' in s ? ' · builtin' : '' }` }))"
      />

      <div class="labeled-input">
        <label for="nr-interrupt">Interrupt Mode</label>
        <InterruptModeSelect
          id="nr-interrupt"
          v-model="form.interruptMode"
          :agents="config.agents"
          data-testid="new-run-interrupt"
        />
      </div>

      <div
        v-if="error"
        class="banner error"
      >
        <i class="icon-error" /> {{ error }}
      </div>

      <footer>
        <button
          type="button"
          class="btn role-secondary"
          @click="$emit('close')"
        >
          Cancel
        </button>
        <button
          type="submit"
          class="btn role-primary"
          :disabled="busy"
          data-testid="new-run-submit"
        >
          <i :class="busy ? 'icon-spinner' : 'icon-play'" /> Start run
        </button>
      </footer>
    </form>
  </dialog>
</template>

<style scoped>
  .modal {
    width: min(600px, 94vw);
    padding: 24px;
    border: 1px solid var(--border);
    border-radius: var(--border-radius);
    background: var(--modal-bg);
    color: var(--body-text);
    box-shadow: 0 8px 32px var(--shadow);
  }

  .modal::backdrop {
    background: var(--overlay-bg);
  }

  form {
    display: flex;
    flex-direction: column;
    gap: 14px;
  }

  h2 {
    display: flex;
    align-items: center;
    gap: 10px;
  }

  p {
    margin: 0;
  }

  .row {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 14px;
  }

  footer {
    display: flex;
    justify-content: flex-end;
    gap: 10px;
    margin-top: 6px;
  }

  .icon-error {
    margin-right: 4px;
  }
</style>
