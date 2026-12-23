<script setup lang="ts">
import {
  computed, nextTick, onBeforeUnmount, onMounted, ref, watch
} from 'vue';
import StepNode from './StepNode.vue';
import {
  directDeps, graphLayout, openQuestions, rerunBlocker, type DashboardConfig, type RunState
} from '../api.ts';

const props = defineProps<{ run: RunState; config: DashboardConfig; selected: string }>();

defineEmits<{ select: [id: string]; rerun: [id: string] }>();

interface Edge { d: string; cls: string }

const canvas = ref<HTMLElement | null>(null);
const wrap = ref<HTMLElement | null>(null);
/** Dragging the background pans the graph: sideways its own scroll, up and down the page's (the nearest scrolling parent). */
const pan = ref<{ x: number; y: number; left: number; top: number; scroller: HTMLElement; moved: boolean } | null>(null);

function scrollParent(el: HTMLElement): HTMLElement {
  for (let p = el.parentElement; p; p = p.parentElement) {
    if (/(auto|scroll)/.test(getComputedStyle(p).overflowY) && p.scrollHeight > p.clientHeight) {
      return p;
    }
  }

  return document.scrollingElement as HTMLElement;
}

function startPan(e: PointerEvent): void {
  const el = wrap.value;

  // Only the background: cards, buttons and links keep their clicks.
  if (!el || e.button !== 0 || (e.target as HTMLElement).closest('.node, button, a, input, select, textarea')) {
    return;
  }
  const scroller = scrollParent(el);

  pan.value = {
    x:     e.clientX,
    y:     e.clientY,
    left:  el.scrollLeft,
    top:   scroller.scrollTop,
    scroller,
    moved: false
  };
  el.setPointerCapture(e.pointerId);
  e.preventDefault();
}

function movePan(e: PointerEvent): void {
  const p = pan.value;

  if (!p || !wrap.value) {
    return;
  }
  p.moved ||= Math.abs(e.clientX - p.x) + Math.abs(e.clientY - p.y) > 4;
  wrap.value.scrollLeft = p.left - (e.clientX - p.x);
  p.scroller.scrollTop = p.top - (e.clientY - p.y);
}

function endPan(e: PointerEvent): void {
  const el = wrap.value;

  if (pan.value && el?.hasPointerCapture(e.pointerId)) {
    el.releasePointerCapture(e.pointerId);
  }
  // Releasing the button after a drag still fires a click: swallow it, so the graph is not re-centred like after a
  // real click on the background.
  if (pan.value?.moved && el) {
    const swallow = (c: MouseEvent) => c.stopPropagation();

    el.addEventListener('click', swallow, {
      capture: true,
      once:    true
    });
    setTimeout(() => el.removeEventListener('click', swallow, { capture: true }), 0);
  }
  pan.value = null;
}

/** Zoom of the graph (CSS `zoom`, so its scroll area follows), kept across runs and reloads. */
const ZOOM_MIN = 0.3;
const ZOOM_MAX = 2;
const ZOOM_KEY = 'rancher-harness.graph-zoom';
const zoom = ref(clampZoom(Number(localStorage.getItem(ZOOM_KEY)) || 1));

function clampZoom(z: number): number {
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(z * 100) / 100));
}

/** Zooms around `anchorX` (a viewport x inside the graph; default its middle), keeping what is under it in place. */
function setZoom(z: number, anchorX?: number): void {
  const el = wrap.value;
  const next = clampZoom(z);

  if (next === zoom.value) {
    return;
  }
  if (el) {
    const box = el.getBoundingClientRect();
    const x = (anchorX ?? box.left + box.width / 2) - box.left;
    const scrollLeft = (el.scrollLeft + x) * (next / zoom.value) - x;

    nextTick(() => {
      el.scrollLeft = scrollLeft;
    });
  }
  zoom.value = next;
  localStorage.setItem(ZOOM_KEY, String(next));
}

/** The whole graph in the panel's width (never above 100%). */
function fitZoom(): void {
  const el = wrap.value;
  const c = canvas.value;

  if (!el || !c) {
    return;
  }
  const style = getComputedStyle(el);
  const room = el.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);

  setZoom(Math.min(1, room / c.offsetWidth));
}

/** Ctrl/⌘ + wheel (and a trackpad pinch, which browsers report as one) zooms; a plain wheel still scrolls the page. */
function onWheel(e: WheelEvent): void {
  if (!e.ctrlKey && !e.metaKey) {
    return;
  }
  e.preventDefault();
  setZoom(zoom.value * Math.exp(-e.deltaY / 300), e.clientX);
}
const edges = ref<Edge[]>([]);
/** Width of the graph's vertical scrollbar, when it has one: the actions keep the same gap from it as from the top. */
const scrollbar = ref(0);
const loopLabel = ref<{ x: number; y: number; text: string } | null>(null);
const size = ref({
  w: 0,
  h: 0
});
const layout = computed(() => graphLayout(props.config.steps));
const colOf = computed(() => Object.fromEntries(layout.value.cells.map((c) => [c.step.id, c.col])));
/** Horizontal gap between columns (`.columns` column-gap). */
const GAP = 56;
const icons = computed(() => Object.fromEntries(props.config.agents.map((a) => [a.name, a.rancherIcon])));
// The engine's built-in steps (run after the pipeline), in their own column at the end.
const builtins = computed(() => Object.values(props.run.builtins || {}));

function draw(): void {
  const el = canvas.value;

  if (!el) {
    return;
  }
  const zoomed = el.getBoundingClientRect();
  // Client rects are zoomed (in browsers that standardized CSS zoom), the edges are drawn inside the zoomed canvas:
  // measure in its own units.
  const k = zoomed.width / el.offsetWidth || 1;
  const unzoom = (r: DOMRect) => new DOMRect(r.left / k, r.top / k, r.width / k, r.height / k);
  const origin = unzoom(zoomed);
  const box = (id: string) => {
    const r = el.querySelector(`[data-step="${ id }"]`)?.getBoundingClientRect();

    return r && unzoom(r);
  };
  const out: Edge[] = [];

  // The cards' box, not scrollWidth/scrollHeight: those include this SVG (64px taller than what it measured), so each
  // redraw of a live run would grow it again.
  size.value = {
    w: el.offsetWidth,
    h: el.offsetHeight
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
      const x1 = a.right - origin.left;
      const y1 = a.top + a.height / 2 - origin.top;
      const x2 = b.left - origin.left - 6;
      const y2 = b.top + b.height / 2 - origin.top;
      const mx = (x1 + x2) / 2;
      // An edge that skips columns bends in the gap after its source, then runs along its target's row, which the
      // skipped columns leave empty (graphLayout).
      const skips = colOf.value[step.id] - colOf.value[dep] > 1;
      const target = props.run.steps[step.id];
      const source = props.run.steps[dep];
      // Only a dependency produced in the target's current iteration feeds it: on a loop re-run the target
      // is fed by the loop edge, not by upstream steps that finished in an earlier iteration.
      const feeding = target.status === 'running' && source.iteration === target.iteration && (source.pass || 0) === (target.pass || 0);

      out.push({
        d:   skips ? `M${ x1 },${ y1 } C${ x1 + GAP / 2 },${ y1 } ${ x1 + GAP / 2 },${ y2 } ${ x1 + GAP },${ y2 } L${ x2 },${ y2 }` : `M${ x1 },${ y1 } C${ mx },${ y1 } ${ mx },${ y2 } ${ x2 },${ y2 }`,
        cls: feeding ? 'active' : source.status === 'done' || source.status === 'skipped' ? 'done' : ''
      });
    }
  }

  const loop = props.run.loop;
  const from = loop && box(loop.from);
  const to = loop && box(loop.to);

  loopLabel.value = null;
  if (loop && from && to) {
    const x1 = from.left + from.width / 2 - origin.left;
    const x2 = to.left + to.width / 2 - origin.left;
    const y1 = from.bottom - origin.top;
    const y2 = to.bottom - origin.top + 6;
    const yb = Math.max(y1, y2) + 36;
    // A cubic Bézier only reaches ~3/4 of the way to its control points: put the label below that.
    const curveBottom = Math.max(y1, y2) + 0.75 * (yb - Math.max(y1, y2));
    const looping = props.run.iteration > 1 && props.run.steps[loop.to].status === 'running';

    out.push({
      d:   `M${ x1 },${ y1 } C${ x1 },${ yb } ${ x2 },${ yb } ${ x2 },${ y2 }`,
      cls: `loop ${ looping ? 'active' : '' }`
    });
    loopLabel.value = {
      x:    (x1 + x2) / 2,
      y:    curveBottom + 18,
      text: `loop-gate · until ${ loop.until.field } = ${ String(loop.until.equals) } · iteration ${ props.run.iteration }/${ props.run.limits.maxIterations }`
    };
  }

  edges.value = out;
}

const redraw = () => nextTick(() => requestAnimationFrame(draw));
let observer: ResizeObserver | null = null;

watch(() => props.run, redraw, { deep: true });
watch(zoom, redraw);
onMounted(() => {
  observer = new ResizeObserver(redraw);
  if (canvas.value) {
    observer.observe(canvas.value);
  }
  if (wrap.value) {
    observer.observe(wrap.value);
  }
  redraw();
});
onBeforeUnmount(() => observer?.disconnect());
</script>

<template>
  <div class="graph-panel">
    <div
      class="graph-zoom"
      data-testid="graph-zoom"
      @click.stop
    >
      <button
        class="btn btn-sm role-tertiary"
        aria-label="Zoom out"
        title="Zoom out (Ctrl/⌘ + wheel)"
        :disabled="zoom <= ZOOM_MIN"
        @click="setZoom(zoom - 0.1)"
      >
        <i class="icon-minus" />
      </button>
      <button
        class="btn btn-sm role-tertiary level"
        aria-label="Reset zoom"
        title="Reset zoom to 100%"
        data-testid="graph-zoom-level"
        @click="setZoom(1)"
      >
        {{ Math.round(zoom * 100) }}%
      </button>
      <button
        class="btn btn-sm role-tertiary"
        aria-label="Zoom in"
        title="Zoom in (Ctrl/⌘ + wheel)"
        :disabled="zoom >= ZOOM_MAX"
        @click="setZoom(zoom + 0.1)"
      >
        <i class="icon-plus" />
      </button>
      <button
        class="btn btn-sm role-tertiary"
        aria-label="Fit to width"
        title="Fit the whole graph in the panel"
        @click="fitZoom"
      >
        Fit
      </button>
    </div>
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
          :height="size.h + 64"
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

  .run-actions,
  .graph-zoom {
    display: flex;
    gap: 8px;
    background: var(--box-bg);
    border-radius: var(--border-radius);
  }

  /* Top-left corner, as far from the panel's left edge as from its top; its top does not move when zooming changes
     the panel's height, so the buttons stay under the pointer. */
  .graph-zoom {
    position: absolute;
    top: 12px;
    left: 12px;
    z-index: 2;
    gap: 4px;
  }

  .graph-zoom .btn {
    min-width: 32px;
    padding: 0 8px;
  }

  .graph-zoom .level {
    min-width: 56px;
  }

  .graph-wrap {
    overflow-x: auto;
    padding: 56px 16px 64px;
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
    min-width: max-content;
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
    animation: flow 1s linear infinite;
  }

  .edges path.loop {
    stroke: var(--loop);
    stroke-dasharray: 5 5;
  }

  .edges path.loop.active {
    animation: flow 0.8s linear infinite;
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

  @keyframes flow {
    to {
      stroke-dashoffset: -24;
    }
  }
</style>
