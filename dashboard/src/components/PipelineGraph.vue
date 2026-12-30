<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import GraphZoom from './GraphZoom.vue';
import StepNode from './StepNode.vue';
import { edgePath, loopPath, useGraphCanvas, type Measured } from '../composables/useGraphCanvas.ts';
import { useStored } from '../composables/useStored.ts';
import {
  directDeps, graphLayout, openQuestions, rerunBlocker, type DashboardConfig, type RunState
} from '../api.ts';

const props = defineProps<{ run: RunState; config: DashboardConfig; selected: string }>();

defineEmits<{ select: [id: string]; rerun: [id: string] }>();

interface Edge { d: string; cls: string }

const canvas = ref<HTMLElement | null>(null);
const wrap = ref<HTMLElement | null>(null);
/** Kept across runs and reloads. */
const zoom = useStored<number>('rancher-harness.graph-zoom', 1);
const edges = ref<Edge[]>([]);
/** Width of the graph's vertical scrollbar, when it has one: the actions keep the same gap from it as from the top. */
const scrollbar = ref(0);
const loopLabel = ref<{ x: number; y: number; text: string } | null>(null);
const size = ref({
  w: 0,
  h: 0
});
/** How far the loop's label goes below the lowest card. */
const below = computed(() => Math.max(0, (loopLabel.value?.y ?? 0) + 8 - size.value.h));
const layout = computed(() => graphLayout(props.config.steps));
const colOf = computed(() => Object.fromEntries(layout.value.cells.map((c) => [c.step.id, c.col])));
const icons = computed(() => Object.fromEntries(props.config.agents.map((a) => [a.name, a.rancherIcon])));
const harnesses = computed(() => new Set(props.config.agents.filter((a) => a.type === 'harness').map((a) => a.name)));
// The engine's built-in steps (run after the pipeline), in their own column at the end.
const builtins = computed(() => Object.values(props.run.builtins || {}));

const {
  pan, startPan, movePan, endPan, setZoom, fitScreen, onWheel, redraw
} = useGraphCanvas({
  wrap,
  canvas,
  zoom,
  draw
});

function draw({ w, h, box }: Measured): void {
  const out: Edge[] = [];

  size.value = {
    w,
    h
  };
  if (wrap.value) {
    const style = getComputedStyle(wrap.value);

    scrollbar.value = wrap.value.offsetWidth - wrap.value.clientWidth - parseFloat(style.borderLeftWidth) - parseFloat(style.borderRightWidth);
  }

  for (const step of props.config.steps) {
    for (const dep of directDeps(props.config.steps, step)) {
      const a = box(dep);
      const b = box(step.id);

      if (!a || !b) {
        continue;
      }
      const target = props.run.steps[step.id];
      const source = props.run.steps[dep];
      // Only a dependency produced in the target's current iteration feeds it: on a loop re-run the target
      // is fed by the loop edge, not by upstream steps that finished in an earlier iteration.
      const feeding = target.status === 'running' && source.iteration === target.iteration && (source.pass || 0) === (target.pass || 0);

      out.push({
        d:   edgePath(a, b, colOf.value[step.id] - colOf.value[dep] > 1),
        cls: feeding ? 'active' : source.status === 'done' || source.status === 'skipped' ? 'done' : ''
      });
    }
  }

  const loop = props.run.loop;
  const from = loop && box(loop.from);
  const to = loop && box(loop.to);

  loopLabel.value = null;
  if (loop && from && to) {
    const looping = props.run.iteration > 1 && props.run.steps[loop.to].status === 'running';
    const { d, label } = loopPath(from, to, props.config.steps.map((s) => box(s.id)));

    out.push({
      d,
      cls: `loop ${ looping ? 'active' : '' }`
    });
    loopLabel.value = {
      ...label,
      text: `loop-gate · until ${ loop.until.field } = ${ String(loop.until.equals) } · iteration ${ props.run.iteration }/${ props.run.limits.maxIterations }`
    };
  }

  edges.value = out;
}

watch(() => props.run, redraw, { deep: true });
</script>

<template>
  <div class="graph-panel">
    <GraphZoom
      :zoom="zoom"
      @zoom="setZoom"
      @fit="fitScreen"
    />
    <div
      class="graph-actions"
      :style="{ right: `${ 12 + scrollbar }px` }"
    >
      <div
        v-if="$slots.actions"
        class="run-actions"
      >
        <slot name="actions" />
      </div>
    </div>
    <div
      ref="wrap"
      class="graph-wrap"
      :class="{ panning: !!pan }"
      :style="{ paddingBottom: `${ 16 + below * zoom }px` }"
      @pointerdown="startPan"
      @pointermove="movePan"
      @pointerup="endPan"
      @pointercancel="endPan"
      @wheel="onWheel"
    >
      <div
        ref="canvas"
        class="canvas"
        :style="{ zoom }"
      >
        <svg
          class="edges"
          :width="size.w"
          :height="size.h"
        >
          <defs>
            <marker
              id="rh-arrow"
              viewBox="0 0 10 10"
              refX="8"
              refY="5"
              markerWidth="7"
              markerHeight="7"
              orient="auto-start-reverse"
            ><path
              d="M0,0 L10,5 L0,10 z"
              class="arrow"
            /></marker>
            <marker
              id="rh-arrow-loop"
              viewBox="0 0 10 10"
              refX="8"
              refY="5"
              markerWidth="7"
              markerHeight="7"
              orient="auto-start-reverse"
            ><path
              d="M0,0 L10,5 L0,10 z"
              class="arrow-loop"
            /></marker>
          </defs>
          <path
            v-for="(e, i) in edges"
            :key="i"
            :d="e.d"
            :class="e.cls"
            :marker-end="e.cls.startsWith('loop') ? 'url(#rh-arrow-loop)' : 'url(#rh-arrow)'"
          />
          <text
            v-if="loopLabel"
            :x="loopLabel.x"
            :y="loopLabel.y"
            text-anchor="middle"
          >↻ {{ loopLabel.text }}</text>
        </svg>
        <div class="columns">
          <div
            v-for="c in layout.cells"
            :key="c.step.id"
            class="cell"
            :style="{ gridColumn: c.col + 1, gridRow: c.row + 1 }"
          >
            <StepNode
              :step="run.steps[c.step.id]"
              :icon="icons[c.step.agent]"
              :is-harness="harnesses.has(c.step.agent)"
              :sub-run="run.subRuns?.[c.step.id]"
              :selected="selected === c.step.id"
              :rerun-blocker="rerunBlocker(run, c.step.id)"
              :waiting="openQuestions(run).some((q) => q.step === c.step.id)"
              @select="$emit('select', $event)"
              @rerun="$emit('rerun', $event)"
            />
          </div>
          <div
            v-if="builtins.length"
            class="col engine"
            data-testid="engine-steps"
            :style="{ gridColumn: layout.cols + 1, gridRow: `1 / span ${ layout.rows }` }"
          >
            <span class="engine-label"><i class="icon-gear" /> Builtin</span>
            <StepNode
              v-for="b in builtins"
              :key="b.id"
              :step="b"
              :icon="b.icon"
              :selected="selected === b.id"
              @select="$emit('select', $event)"
            />
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
  .graph-panel {
    position: relative;
    margin: 16px 0;
    border: 1px solid var(--border);
    border-radius: var(--border-radius);
    background: radial-gradient(circle at 1px 1px, var(--border) 1px, transparent 0) 0 0 / 20px 20px, var(--box-bg);
  }

  /* Outside the horizontally scrolling area, so the zoom and run actions stay in the panel's top-right corner (its top
     does not move when zooming changes its height). */
  .graph-actions {
    position: absolute;
    top: 12px;
    right: 12px;
    z-index: 2;
  }

  .run-actions {
    display: flex;
    gap: 8px;
    background: var(--box-bg);
    border-radius: var(--border-radius);
  }

  .graph-wrap {
    overflow-x: auto;
    padding: 56px 16px 16px;

    /* The page's sticky header (56px), and some air: what Fit keeps clear of. */
    scroll-margin: 64px 0 8px;
    cursor: grab;
  }

  .graph-wrap.panning {
    cursor: grabbing;
    user-select: none;
  }

  .graph-wrap :deep(.node) {
    cursor: pointer;
  }

  .graph-actions :slotted(.btn) {
    gap: 6px;
  }

  /* The row's gap spaces them; a margin of the parent's buttons would push them off the zoom row's right edge. */
  .graph-actions .run-actions :slotted(.btn.btn-sm) {
    margin-right: 0;
  }

  .graph-actions :slotted(.btn .label) {
    white-space: nowrap;
  }

  .canvas {
    --loop: color-mix(in srgb, var(--warning) 55%, var(--body-text));

    position: relative;
    width: max-content;
  }

  .columns {
    position: relative;
    z-index: 1;
    display: grid;
    grid-auto-columns: 280px;
    gap: 20px 56px;
    align-items: center;
  }

  .col {
    display: flex;
    flex-direction: column;
    gap: 20px;
  }

  .col.engine {
    gap: 8px;
    padding-left: 28px;
    border-left: 1px dashed var(--border);
  }

  .engine-label {
    display: flex;
    align-items: center;
    gap: 6px;
    color: var(--muted);
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }

  .edges {
    position: absolute;
    inset: 0;
    z-index: 0;
    overflow: visible;
    pointer-events: none;
  }

  .edges path {
    fill: none;
    stroke: var(--input-border);
    stroke-width: 2;
  }

  .edges path.done {
    stroke: var(--success);
  }

  .edges path.active {
    stroke: var(--info);
    stroke-dasharray: 6 6;
    animation: flow 2.5s linear infinite;
  }

  .edges path.loop {
    stroke: var(--loop);
    stroke-dasharray: 5 5;
  }

  .edges path.loop.active {
    animation: flow 2s linear infinite;
  }

  .edges .arrow {
    fill: var(--input-border);
    stroke: none;
  }

  .edges .arrow-loop {
    fill: var(--loop);
    stroke: none;
  }

  .edges text {
    fill: var(--body-text);
    font-size: 12px;
    font-weight: 700;
    paint-order: stroke;
    stroke: var(--box-bg);
    stroke-width: 5px;
    stroke-linejoin: round;
  }

  /* The dashes move towards the card that runs: 60 is a whole number of both patterns, so that they do not jump. */
  @keyframes flow {
    to {
      stroke-dashoffset: -60;
    }
  }
</style>
