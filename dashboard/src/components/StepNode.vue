<script setup lang="ts">
import {
  computed, nextTick, onBeforeUnmount, onMounted, ref, watch
} from 'vue';
import BadgeState from './BadgeState.vue';
import {
  agentOf, duration, subRunFailed, subRunPage, type StepState, type SubRun
} from '../api.ts';
import { useNow } from '../composables/useNow.ts';
import { usePointed } from '../composables/usePointed.ts';

/**
 * `rerunBlocker`: why the run cannot restart from this card now (null = it can). `waiting`: its agent asked the user something.
 * `subRun`: the run of another harness that does its work, once it is started. */
const props = defineProps<{ step: StepState; icon?: string; isHarness?: boolean; subRun?: SubRun; selected: boolean; rerunBlocker?: string | null; waiting?: boolean }>();
const emit = defineEmits<{ select: [id: string]; rerun: [id: string] }>();

const now = useNow();
const { isPointed, pointable } = usePointed();
const subRunUrl = computed(() => (props.subRun ? subRunPage(props.subRun, location.pathname) : ''));
const subRunTitle = computed(() => {
  if (!props.subRun) {
    return props.step.finishedAt ? 'It has no run of the other harness to open' : 'Its run in the other harness has not started yet';
  }

  return subRunUrl.value ? `Open its run in the other harness: ${ props.subRun.id }` : `Its run ${ props.subRun.id } is at ${ props.subRun.url }, an address inside the cluster: open this dashboard through Rancher to follow the link`;
});
const canRerun = computed(() => !props.step.disabled && !props.step.builtin && props.step.status !== 'pending');
const buttons = computed(() => Number(canRerun.value) + Number(!!props.isHarness && !props.step.disabled));
const last = computed(() => props.step.history[props.step.history.length - 1]);
const result = computed(() => (last.value?.result === 'pass' || last.value?.result === 'fail' ? last.value.result : null));
const time = computed(() => (props.step.startedAt ? duration(props.step.startedAt, props.step.finishedAt, now.value) : ''));
const text = computed(() => props.step.error || props.step.summary || props.step.description);

// Summaries are clamped to a few lines; the toggle only appears when the text actually overflows.
const summary = ref<HTMLElement | null>(null);
const expanded = ref(false);
const overflows = ref(false);
const measure = () => {
  const el = summary.value;

  if (el && !expanded.value) {
    overflows.value = el.scrollHeight > el.clientHeight + 1;
  }
};
let observer: ResizeObserver | null = null;

watch(text, () => {
  expanded.value = false;
  nextTick(measure);
});
onMounted(() => {
  observer = new ResizeObserver(measure);
  if (summary.value) {
    observer.observe(summary.value);
  }
  measure();
});
onBeforeUnmount(() => observer?.disconnect());
</script>

<template>
  <div
    role="button"
    tabindex="0"
    class="node"
    :class="[step.disabled ? 'skipped disabled' : subRunFailed(step) ? 'failed' : step.status, { selected, waiting, builtin: step.builtin, harness: isHarness }]"
    :aria-pressed="selected"
    :data-step="step.id"
    :data-testid="`node-${ step.id }`"
    v-on="pointable(step.id)"
    @click="emit('select', step.id)"
    @keydown.enter.self.prevent="emit('select', step.id)"
    @keydown.space.self.prevent="emit('select', step.id)"
  >
    <div class="head">
      <i
        class="node-icon"
        :class="step.status === 'running' ? 'icon-spinner icon-spin' : `icon-${ icon || 'gear' }`"
      />
      <span class="title">{{ step.title }}</span>
      <span
        v-if="step.builtin"
        class="tag outline"
        title="A step of the engine, run after the pipeline"
      >builtin</span>
      <span
        v-else-if="step.optional"
        class="tag outline"
      >optional</span>
      <div
        v-if="buttons"
        class="actions"
        :style="{ '--buttons': buttons }"
      >
        <template v-if="isPointed(step.id)">
          <button
            v-if="canRerun"
            type="button"
            class="action"
            :disabled="!!rerunBlocker"
            :title="rerunBlocker || 'Edit the prompt and rerun from here'"
            :aria-label="`Edit the prompt of ${ step.title } and rerun from here`"
            :data-testid="`rerun-${ step.id }`"
            @click.stop="emit('rerun', step.id)"
            @keydown.stop
          >
            <i class="icon-edit" />
          </button>
          <a
            v-if="isHarness"
            class="action"
            :class="{ off: !subRunUrl }"
            :href="subRunUrl || undefined"
            target="_blank"
            rel="noopener"
            :title="subRunTitle"
            :aria-label="subRunTitle"
            :data-testid="`open-${ step.id }`"
            @click.stop
            @keydown.stop
          >
            <i class="icon-external-link" />
          </a>
        </template>
      </div>
    </div>
    <span class="id">{{ step.builtin ? 'after the run' : `${ step.id } · ${ agentOf(step) }` }}</span>
    <span
      ref="summary"
      class="summary"
      :class="{ expanded }"
      :title="expanded ? undefined : text"
    >{{ text }}</span>
    <button
      v-if="overflows || expanded"
      type="button"
      class="toggle"
      :aria-expanded="expanded"
      :data-testid="`toggle-${ step.id }`"
      @click.stop="expanded = !expanded"
    >
      <i :class="expanded ? 'icon-chevron-up' : 'icon-chevron-down'" /> {{ expanded ? 'Show less' : 'Show more' }}
    </button>
    <div class="foot">
      <div class="badges">
        <BadgeState
          v-if="step.disabled"
          state="disabled"
          label="Disabled"
          title="Turned off for this run: its agent does not run"
        />
        <BadgeState
          v-else-if="waiting"
          state="warning"
          label="Your turn"
          title="Its agent asked a question: reply in the chat"
          :data-testid="`waiting-${ step.id }`"
        />
        <BadgeState
          v-else-if="subRunFailed(step)"
          state="failed"
          title="Its run in the other harness failed. This run goes on"
          :data-testid="`subrun-failed-${ step.id }`"
        />
        <BadgeState
          v-else
          :state="step.status"
        />
        <BadgeState
          v-if="result && !step.disabled"
          :state="result"
        />
        <BadgeState
          v-if="step.status === 'done' && step.warnings?.length"
          state="warning"
          :title="`Reported done, but could not read:\n${ step.warnings.join('\n') }`"
          :data-testid="`warning-${ step.id }`"
        />
      </div>
      <span class="text-muted">
        <template v-if="step.builtin">{{ time }}</template>
        <template v-else>
          <template v-if="step.iteration">it {{ step.iteration }}</template>
          <template v-if="step.attempts > 1"> · try {{ step.attempts }}</template>
          <template v-if="time"> · {{ time }}</template>
        </template>
      </span>
    </div>
  </div>
</template>

<style scoped>
  .node {
    --ring: var(--primary);

    display: flex;
    flex-direction: column;
    gap: 6px;
    width: 100%;
    min-width: 0;
    padding: 12px 14px;
    border: 1px solid var(--border);
    border-radius: var(--border-radius);
    background: var(--body-bg);
    color: var(--body-text);
    font: inherit;
    text-align: left;
    cursor: pointer;
    box-shadow: 0 1px 3px var(--shadow);
    transition: border-color 0.15s, transform 0.15s; /* not box-shadow: the layers of .harness would move */
  }

  /* The work of this agent is a run of another harness: two more cards behind it, with a border that sets them apart. */
  .node.harness {
    --edge: color-mix(in srgb, var(--muted) 65%, var(--border));
    --stack:
      5px 5px 0 -1px var(--body-bg),
      5px 5px 0 0 var(--edge),
      10px 10px 0 -1px var(--body-bg),
      10px 10px 0 0 var(--edge);

    border-color: var(--edge);
    box-shadow: var(--stack);
  }

  .node:focus-visible {
    outline: 2px solid var(--primary);
    outline-offset: 2px;
  }

  .node.running {
    --ring: var(--info);
    --glow: 0 0 0 2px var(--info-banner-bg), 0 0 18px var(--info-banner-bg);

    border-color: var(--ring);
    box-shadow: var(--glow), var(--stack, 0 0 transparent);
  }

  /* Pointed at (thin) or selected (thick), a card has one colour: that of its status when it runs, failed or was cancelled. */
  .node:hover,
  .node.selected {
    border-color: var(--ring);
    box-shadow: var(--glow, 0 0 transparent), var(--stack, 0 0 transparent);
  }

  .node:hover {
    transform: translateY(-1px);
  }

  .node.selected {
    box-shadow: 0 0 0 2px var(--ring), var(--glow, 0 0 transparent), var(--stack, 0 0 transparent);
  }

  .node.done {
    border-left: 4px solid var(--success);
  }

  .node.failed {
    --ring: var(--error);

    border-left: 4px solid var(--error);
  }

  .node.cancelled {
    --ring: var(--warning);

    border-left: 4px solid var(--warning);
  }

  .node.skipped {
    opacity: 0.65;
    border-style: dashed;
  }

  /* Built-in steps of the engine: discreet until they run, are picked or hovered. */
  .head {
    display: flex;
    align-items: center;
    gap: 10px;
  }

  /* The colour of the status badge (base.css); green, red and yellow a bit brighter. */
  .node-icon {
    font-size: 20px;
    color: var(--muted);
  }

  .running .node-icon {
    color: var(--info);
  }

  .done .node-icon {
    color: oklch(from var(--success) calc(l + (1 - l) * 0.35) c h);
  }

  .failed .node-icon {
    color: oklch(from var(--error) calc(l + (1 - l) * 0.35) c h);
  }

  /* On white, a brighter yellow cannot be seen. */
  .cancelled .node-icon,
  .waiting .node-icon {
    color: light-dark(var(--warning), oklch(from var(--warning) calc(l + (1 - l) * 0.35) c h));
  }

  .title {
    flex: 1;
    font-family: var(--title-font-family);
    font-size: 15px;
    font-weight: 600;
  }

  .id {
    color: var(--muted);
    font-size: 11px;
  }

  .summary {
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 3;
    line-clamp: 3;
    overflow: hidden;
    min-height: 34px;
    color: var(--muted);
    font-size: 12px;
    line-height: 1.4;
    overflow-wrap: anywhere;
  }

  .summary.expanded {
    display: block;
    -webkit-line-clamp: unset;
    line-clamp: none;
    max-height: 240px;
    overflow-y: auto;
  }

  /* As wide as the card's buttons also while they are not shown, so that the title does not move. */
  .actions {
    display: flex;
    flex-shrink: 0;
    align-self: flex-start;
    gap: 4px;
    width: calc(var(--buttons) * 30px - 4px);
    height: 26px;
    margin: -4px -6px -4px 0;
  }

  .action {
    display: grid;
    place-items: center;
    width: 26px;
    height: 26px;
    padding: 0;
    border: 0;
    border-radius: var(--border-radius);
    background: none;
    color: var(--muted);
    cursor: pointer;
    transition: color 0.15s;
  }

  .action.off,
  .action:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  .action:hover:not(:disabled, .off) {
    color: var(--primary);
    text-decoration: none;
  }

  .action:focus-visible {
    outline: 2px solid var(--primary);
  }

  .toggle {
    align-self: flex-start;
    display: inline-flex;
    align-items: center;
    gap: 4px;
    margin-top: -2px;
    padding: 0;
    border: 0;
    background: none;
    color: var(--link);
    font: inherit;
    font-size: 12px;
    cursor: pointer;
  }

  .toggle:hover {
    text-decoration: underline;
  }

  .foot {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
    font-size: 11px;
  }

  .badges {
    display: inline-flex;
    gap: 4px;
  }
</style>
