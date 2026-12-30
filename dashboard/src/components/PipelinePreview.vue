<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import GraphZoom from './GraphZoom.vue';
import { edgePath, loopPath, useGraphCanvas, type Measured } from '../composables/useGraphCanvas.ts';
import {
  directDeps, graphLayout, startStages, type DashboardConfig, type StepConfig
} from '../api.ts';

/**
 * How a run of the pipeline works, before there is one: drawn as a plan – which steps run together, what each does and
 * hands on, what turns it off – and without the statuses of a run.
 */
const props = defineProps<{ config: DashboardConfig }>();

/** `also`: a result a step gets from further back; drawn only while one of the two is pointed at. */
interface Edge { from: string; to: string; kind: 'next' | 'also' | 'loop'; d: string }

const INPUTS = '$inputs';
/** In every result: they say nothing about what a step hands on. */
const COMMON_FIELDS = ['status', 'summary'];
const MAX_FIELDS = 4;
/** `.columns` column-gap. */
const GAP = 40;
/** It is there to be read: it opens no smaller than this, and scrolls. */
const READABLE = 0.85;

const canvas = ref<HTMLElement | null>(null);
const wrap = ref<HTMLElement | null>(null);
const zoom = ref(1);
const size = ref({
  w: 0,
  h: 0
});
const edges = ref<Edge[]>([]);
const loopLabel = ref<{ x: number; y: number } | null>(null);
/** The card under the pointer or with the focus: its connections stand out. */
const active = ref('');

/** How far the loop's label (two lines) goes below the lowest card. */
const below = computed(() => Math.max(0, (loopLabel.value?.y ?? 0) + 24 - size.value.h));
const layout = computed(() => graphLayout(props.config.steps));
const starts = computed(() => startStages(props.config.steps));
const agentOf = (name: string) => props.config.agents.find((a) => a.name === name);
const titles = computed(() => new Map(props.config.steps.map((s) => [s.id, agentOf(s.agent)?.title || s.agent])));
const names = (ids: string[]) => ids.map((id) => titles.value.get(id) || id).join(', ');

/** The steps that do not run by default: turned off, or useless without one that is. */
const off = computed(() => {
  const ids = new Set(props.config.steps.filter((s) => props.config.enabled?.[s.id] === false).map((s) => s.id));

  for (let before = -1; before !== ids.size;) {
    before = ids.size;
    props.config.steps.filter((s) => s.requires?.some((r) => ids.has(r))).forEach((s) => ids.add(s.id));
  }

  return ids;
});

function describe(step: StepConfig) {
  const agent = agentOf(step.agent);
  const fields = (agent?.output.required || []).filter((f) => !COMMON_FIELDS.includes(f));
  const direct = directDeps(props.config.steps, step);

  return {
    id:        step.id,
    agent:     step.agent,
    title:     titles.value.get(step.id),
    icon:      agent?.rancherIcon || 'gear',
    isHarness: agent?.type === 'harness',
    text:      agent?.description || '',
    off:       off.value.has(step.id),
    fields:    fields.slice(0, MAX_FIELDS),
    more:      fields.slice(MAX_FIELDS),
    also:      names((step.dependsOn || []).filter((d) => !direct.includes(d))),
    rules:     [
      ...(props.config.enabled?.[step.id] === false ? ['Off by default'] : []),
      ...(step.requires?.length ? [`Skipped when ${ names(step.requires) } is off`] : []),
      ...(step.optional ? ['The run goes on if it fails'] : [])
    ]
  };
}

const cards = computed(() => layout.value.cells.map((c) => ({
  ...describe(c.step),
  col:   c.col,
  row:   c.row,
  // Drawn next to the step that needs it, but it does not wait for the stage before.
  early: starts.value.get(c.step.id)! < c.col ? `Starts with stage ${ starts.value.get(c.step.id)! + 1 }` : ''
})));
/** How many steps start in each. */
const stages = computed(() => Array.from({ length: layout.value.cols }, (_, i) => [...starts.value.values()].filter((s) => s === i).length));
const builtins = computed(() => (props.config.builtins || []).map((b) => {
  const agent = agentOf(b.agent);

  return {
    ...b,
    title: agent?.title || b.agent,
    icon:  agent?.rancherIcon || 'gear',
    text:  agent?.description || '',
    off:   props.config.enabled?.[b.id] === false
  };
}));

const related = computed(() => new Set([active.value, ...edges.value.filter((e) => e.from === active.value || e.to === active.value).flatMap((e) => [e.from, e.to])]));
const isDim = (id: string) => !!active.value && !related.value.has(id);
const touches = (e: Edge) => e.from === active.value || e.to === active.value;
/** The `also` ones only for the card pointed at. */
const shownEdges = computed(() => edges.value.filter((e) => e.kind !== 'also' || touches(e)));

const {
  pan, startPan, movePan, endPan, setZoom, fitWidth, fitScreen, onWheel
} = useGraphCanvas({
  wrap,
  canvas,
  zoom,
  draw
});

onMounted(() => fitWidth(READABLE));

function draw({ w, h, box }: Measured): void {
  const out: Edge[] = [];
  const connect = (from: string, to: string, kind: Edge['kind'], skips = false) => {
    const a = box(from);
    const b = box(to);

    if (a && b) {
      out.push({
        from,
        to,
        kind,
        d: edgePath(a, b, skips, GAP)
      });
    }
  };
  const colOf = new Map(cards.value.map((c) => [c.id, c.col]));

  size.value = {
    w,
    h
  };
  for (const step of props.config.steps) {
    const direct = directDeps(props.config.steps, step);

    if (!step.dependsOn?.length) {
      connect(INPUTS, step.id, 'next');
    }
    for (const dep of step.dependsOn || []) {
      connect(dep, step.id, direct.includes(dep) ? 'next' : 'also', direct.includes(dep) && colOf.get(step.id)! - colOf.get(dep)! > 1);
    }
  }
  const { loop } = props.config;
  const from = loop && box(loop.from);
  const to = loop && box(loop.to);

  loopLabel.value = null;
  if (loop && from && to) {
    const { d, label } = loopPath(from, to);

    out.push({
      from: loop.from,
      to:   loop.to,
      kind: 'loop',
      d
    });
    loopLabel.value = label;
  }
  edges.value = out;
}
</script>

<template>
  <section
    class="box preview"
    data-testid="pipeline-preview"
  >
    <h3><i class="icon-os-management" /> Preview</h3>
    <p class="text-muted">
      A step starts when every step it waits for is done, and gets their results.
      Point at a step to follow its connections.
    </p>
    <div class="panel">
      <GraphZoom
        :zoom="zoom"
        @zoom="setZoom"
        @fit="fitScreen"
      />
      <div
        ref="wrap"
        class="wrap"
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
            :class="{ following: !!active }"
            :width="size.w"
            :height="size.h"
            aria-hidden="true"
          >
            <defs>
              <marker
                v-for="kind in ['next', 'also', 'loop']"
                :id="`rh-preview-${ kind }`"
                :key="kind"
                viewBox="0 0 10 10"
                refX="8"
                refY="5"
                markerWidth="7"
                markerHeight="7"
                orient="auto-start-reverse"
              ><path
                d="M1,1 L8,5 L1,9"
                class="arrow"
                :class="kind"
              /></marker>
            </defs>
            <path
              v-for="e in shownEdges"
              :key="`${ e.from }-${ e.to }-${ e.kind }`"
              :d="e.d"
              :class="[e.kind, { on: touches(e) }]"
              :marker-end="`url(#rh-preview-${ e.kind })`"
            />
            <text
              v-if="loopLabel && config.loop"
              :x="loopLabel.x"
              :y="loopLabel.y"
              text-anchor="middle"
            >
              <tspan>↻ {{ titles.get(config.loop.to) }} works again with the {{ config.loop.feedbackField }}</tspan>
              <tspan
                :x="loopLabel.x"
                dy="16"
              >until {{ config.loop.until.field }} = {{ config.loop.until.equals }}, {{ config.limits?.maxIterations }} {{ config.limits?.maxIterations === 1 ? 'round' : 'rounds' }} at most</tspan>
            </text>
          </svg>
          <div class="columns">
            <div class="stage first">
              Start
            </div>
            <div
              v-for="(count, i) in stages"
              :key="i"
              class="stage"
              :style="{ gridColumn: i + 2 }"
            >
              Stage {{ i + 1 }}<span v-if="count > 1"> · {{ count }} start together</span>
            </div>
            <div
              v-if="builtins.length"
              class="stage"
              :style="{ gridColumn: layout.cols + 2 }"
            >
              After the pipeline
            </div>

            <div
              class="node inputs"
              :class="{ dim: isDim(INPUTS) }"
              :data-step="INPUTS"
              :style="{ gridColumn: 1, gridRow: `2 / span ${ layout.rows }` }"
            >
              <b>Run inputs</b>
              <ul v-if="config.inputs?.length">
                <li
                  v-for="i in config.inputs"
                  :key="i.key"
                >
                  {{ i.label }}<span
                    v-if="i.required"
                    title="Required"
                  > *</span>
                </li>
              </ul>
              <p>{{ config.inputs?.length ? 'and a prompt' : 'A prompt' }}. Every agent gets them.</p>
            </div>

            <a
              v-for="c in cards"
              :key="c.id"
              class="node"
              :class="{ off: c.off, dim: isDim(c.id), harness: c.isHarness }"
              :href="`#/agents/${ c.agent }`"
              :data-step="c.id"
              :data-testid="`preview-${ c.id }`"
              :style="{ gridColumn: c.col + 2, gridRow: c.row + 2 }"
              @mouseenter="active = c.id"
              @mouseleave="active = ''"
              @focus="active = c.id"
              @blur="active = ''"
            >
              <span class="title"><i :class="`icon-${ c.icon }`" /> {{ c.title }}</span>
              <span
                class="text"
                :title="c.text"
              >{{ c.text }}</span>
              <span
                v-if="c.fields.length"
                class="line"
              >
                <span class="key">Hands on</span>
                <span><template
                  v-for="(f, i) in c.fields"
                  :key="f"
                >{{ i ? ', ' : '' }}<code>{{ f }}</code></template><span
                  v-if="c.more.length"
                  :title="c.more.join(', ')"
                > +{{ c.more.length }}</span></span>
              </span>
              <span
                v-if="c.also"
                class="line"
              ><span class="key">Also gets</span> <span>{{ c.also }}</span></span>
              <span
                v-if="c.early"
                class="rule"
              >{{ c.early }}</span>
              <span
                v-for="r in c.rules"
                :key="r"
                class="rule"
              >{{ r }}</span>
            </a>

            <div
              v-if="builtins.length"
              class="after"
              :style="{ gridColumn: layout.cols + 2, gridRow: `2 / span ${ layout.rows }` }"
            >
              <a
                v-for="b in builtins"
                :key="b.id"
                class="node"
                :class="{ off: b.off, dim: !!active }"
                :href="`#/agents/${ b.agent }`"
                :data-testid="`preview-${ b.id }`"
              >
                <span class="title"><i :class="`icon-${ b.icon }`" /> {{ b.title }}</span>
                <span
                  class="text"
                  :title="b.text"
                >{{ b.text }}</span>
                <span
                  v-if="b.state"
                  class="line"
                ><span class="key">Keeps</span> <span><code>{{ b.state }}</code>{{ b.shares === 'steps' ? ', which every step of the next runs gets' : '' }}</span></span>
                <span class="rule">{{ b.off ? 'Off by default' : 'Also when the run failed; never changes its result' }}</span>
              </a>
            </div>
          </div>
        </div>
      </div>
    </div>
    <ul class="legend">
      <li>
        <svg><path
          class="next"
          d="M0,6 H28"
        /></svg> waits for it and gets its result
      </li>
      <li v-if="cards.some((c) => c.also)">
        <svg><path
          class="also"
          d="M0,6 H28"
        /></svg> also gets its result (when pointed at)
      </li>
      <li v-if="config.loop">
        <svg><path
          class="loop"
          d="M0,6 H28"
        /></svg> works again
      </li>
      <li v-if="off.size">
        <span class="swatch" /> does not run by default
      </li>
    </ul>
  </section>
</template>

<style scoped>
  .preview {
    /* The ink of the drawing: one colour, unlike a run's statuses. */
    --ink: color-mix(in srgb, var(--primary) 70%, var(--body-text));
    --loop: color-mix(in srgb, var(--warning) 55%, var(--body-text));

    padding: 16px;
  }

  h3 {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .preview > p {
    margin: 8px 0 12px;
  }

  /* Graph paper, where a run has dots. */
  .panel {
    position: relative;
    border: 1px dashed color-mix(in srgb, var(--ink) 45%, var(--border));
    border-radius: var(--border-radius);
    background:
      linear-gradient(color-mix(in srgb, var(--ink) 7%, transparent) 1px, transparent 0) 0 0 / 24px 24px,
      linear-gradient(90deg, color-mix(in srgb, var(--ink) 7%, transparent) 1px, transparent 0) 0 0 / 24px 24px,
      var(--box-bg);
  }

  .wrap {
    overflow-x: auto;
    padding: 56px 16px 16px;

    /* The page's sticky header (56px), and some air: what Fit keeps clear of. */
    scroll-margin: 64px 0 8px;
    cursor: grab;
  }

  .wrap.panning {
    cursor: grabbing;
    user-select: none;
  }

  .canvas {
    position: relative;
    width: max-content;
  }

  .columns {
    position: relative;
    z-index: 1;
    display: grid;
    grid-template-columns: 130px;
    grid-auto-columns: 214px;
    gap: 14px 40px;
    align-items: center;
  }

  .stage {
    grid-row: 1;
    padding-bottom: 6px;
    border-bottom: 1px solid color-mix(in srgb, var(--ink) 45%, transparent);
    color: var(--ink);
    font-size: 12px;
    font-weight: 700;
  }

  .stage span {
    color: var(--muted);
    font-weight: 400;
  }

  .stage.first {
    grid-column: 1;
  }

  .node {
    display: flex;
    flex-direction: column;
    gap: 5px;
    min-width: 0;
    padding: 8px 10px;
    border: 1px solid var(--ink);
    border-radius: 2px;
    background: var(--box-bg);
    color: var(--body-text);
    font-size: 12px;
    line-height: 1.35;
    text-decoration: none;
    transition: opacity 0.15s;
  }

  a.node:hover,
  a.node:focus-visible {
    outline: 1px solid var(--ink);
  }

  /* The work of this agent is a run of another harness: two more cards behind it. */
  .node.harness {
    box-shadow:
      5px 5px 0 -1px var(--box-bg),
      5px 5px 0 0 var(--ink),
      10px 10px 0 -1px var(--box-bg),
      10px 10px 0 0 var(--ink);
  }

  .node.off {
    border-style: dashed;
    color: var(--muted);
  }

  .node.dim {
    opacity: 0.35;
  }

  .title {
    font-family: var(--title-font-family);
    font-size: 14px;
    font-weight: 600;
  }

  .title i {
    color: var(--ink);
  }

  .text {
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 4;
    line-clamp: 4;
    overflow: hidden;
  }

  .line {
    display: flex;
    gap: 8px;
    color: var(--muted);
    overflow-wrap: anywhere;
  }

  .key {
    flex-shrink: 0;
    width: 56px;
    color: var(--ink);
  }

  .node code {
    font-size: 11px;
  }

  .rule {
    padding-left: 8px;
    border-left: 2px solid color-mix(in srgb, var(--ink) 45%, transparent);
    color: var(--muted);
  }

  .inputs ul {
    margin: 0;
    padding-left: 16px;
  }

  .inputs p {
    margin: 0;
    color: var(--muted);
  }

  .after {
    display: flex;
    flex-direction: column;
    gap: 20px;
  }

  .edges {
    position: absolute;
    inset: 0;
    z-index: 0;
    overflow: visible;
    pointer-events: none;
  }

  path {
    fill: none;
    stroke: var(--ink);
    stroke-width: 1.5;
  }

  path.loop {
    stroke: var(--loop);
    stroke-dasharray: 5 5;
  }

  path.also {
    stroke-dasharray: 2 4;
  }

  path.arrow {
    stroke-dasharray: none;
  }

  .edges > path {
    transition: opacity 0.15s;
  }

  .edges.following > path {
    opacity: 0.2;
  }

  .edges.following > path.on {
    opacity: 1;
    stroke-width: 2;
  }

  .edges text {
    fill: var(--loop);
    font-size: 12px;
    font-weight: 700;
    paint-order: stroke;
    stroke: var(--box-bg);
    stroke-width: 5px;
    stroke-linejoin: round;
  }

  .legend {
    display: flex;
    flex-wrap: wrap;
    gap: 4px 20px;
    margin: 10px 0 0;
    padding: 0;
    list-style: none;
    color: var(--muted);
    font-size: 12px;
  }

  .legend li {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .legend svg {
    width: 28px;
    height: 12px;
  }

  .swatch {
    width: 20px;
    height: 12px;
    border: 1px dashed var(--ink);
    border-radius: 2px;
  }
</style>
