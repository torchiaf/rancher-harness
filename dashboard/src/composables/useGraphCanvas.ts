import {
  nextTick, onBeforeUnmount, onMounted, ref, watch, type Ref
} from 'vue';
import { fitLevel } from '../api.ts';

/** Zoom of a graph (CSS `zoom`, so its scroll area follows). */
export const ZOOM_MIN = 0.3;
export const ZOOM_MAX = 2;

/** Horizontal gap between the columns of a run's graph (`.columns` column-gap). */
const GAP = 56;

/** What a graph measured, in the canvas's own (unzoomed) units. `box`: the card of a step (`data-step`), from the canvas's corner. */
export interface Measured {
  w: number;
  h: number;
  box: (step: string) => DOMRect | null;
}

/** The line between two cards; `skips`: with columns in between. */
export function edgePath(a: DOMRect, b: DOMRect, skips = false, gap = GAP): string {
  const x1 = a.right;
  const y1 = a.top + a.height / 2;
  const x2 = b.left - 6;
  const y2 = b.top + b.height / 2;
  const mx = (x1 + x2) / 2;

  // An edge that skips columns bends in the gap after its source, then runs along its target's row, which the
  // skipped columns leave empty (graphLayout).
  return skips ? `M${ x1 },${ y1 } C${ x1 + gap / 2 },${ y1 } ${ x1 + gap / 2 },${ y2 } ${ x1 + gap },${ y2 } L${ x2 },${ y2 }` : `M${ x1 },${ y1 } C${ mx },${ y1 } ${ mx },${ y2 } ${ x2 },${ y2 }`;
}

/**
 * The line of the loop, from the step that checks back to the one that works again, and where its label goes: below every one of
 * the `cards` it passes.
 */
export function loopPath(from: DOMRect, to: DOMRect, cards: (DOMRect | null)[]): { d: string; label: { x: number; y: number } } {
  const x1 = from.left + from.width / 2;
  const x2 = to.left + to.width / 2;
  const passed = cards.filter((c): c is DOMRect => !!c && c.right > to.left && c.left < from.right);
  const y = Math.max(from.bottom, to.bottom, ...passed.map((c) => c.bottom)) + 24;
  const r = 16;

  return {
    d:     `M${ x1 },${ from.bottom } V${ y - r } Q${ x1 },${ y } ${ x1 - r },${ y } H${ x2 + r } Q${ x2 },${ y } ${ x2 },${ y - r } V${ to.bottom + 6 }`,
    label: {
      x: (x1 + x2) / 2,
      y: y + 18
    }
  };
}

function scrollParent(el: HTMLElement): HTMLElement {
  for (let p = el.parentElement; p; p = p.parentElement) {
    if (/(auto|scroll)/.test(getComputedStyle(p).overflowY) && p.scrollHeight > p.clientHeight) {
      return p;
    }
  }

  return document.scrollingElement as HTMLElement;
}

/**
 * Moving around a graph drawn as cards (HTML) over lines (SVG): dragging its background, zooming, and `draw`ing the
 * lines again whenever the cards may have moved. `wrap` scrolls, `canvas` is what is zoomed.
 */
export function useGraphCanvas({
  wrap, canvas, zoom, draw
}: { wrap: Ref<HTMLElement | null>; canvas: Ref<HTMLElement | null>; zoom: Ref<number>; draw: (measured: Measured) => void }) {
  /** Dragging the background pans the graph: sideways its own scroll, up and down the page's (the nearest scrolling parent). */
  const pan = ref<{ x: number; y: number; left: number; top: number; scroller: HTMLElement; moved: boolean } | null>(null);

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

  /** Zooms around `anchorX` (a viewport x inside the graph; default its middle), keeping what is under it in place. */
  function setZoom(z: number, anchorX?: number): void {
    const el = wrap.value;
    const next = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(z * 100) / 100));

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
  }

  /** The zoom that fits the graph in the panel's width and in `height`, the panel's own padding included. */
  function levelFor(el: HTMLElement, c: HTMLElement, height: number, min = ZOOM_MIN): number {
    const style = getComputedStyle(el);

    return fitLevel({
      w: el.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
      h: height - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom)
    }, {
      w: c.offsetWidth,
      h: c.offsetHeight
    }, min);
  }

  /** The graph in the panel's width, however tall. */
  function fitWidth(min?: number): void {
    if (wrap.value && canvas.value) {
      setZoom(levelFor(wrap.value, canvas.value, Infinity, min));
    }
  }

  /** The whole graph on the screen: in the panel's width and the window's height, scrolled into view. */
  async function fitScreen(): Promise<void> {
    const el = wrap.value;
    const c = canvas.value;

    if (!el || !c) {
      return;
    }
    // Its scroll margins are what covers the page (the sticky header); scrollIntoView keeps clear of them too.
    const { scrollMarginTop, scrollMarginBottom } = getComputedStyle(el);
    const height = window.innerHeight - parseFloat(scrollMarginTop) - parseFloat(scrollMarginBottom);

    // Twice: borders stay 1px at any zoom, so the graph's proportions change a little with it.
    for (let pass = 0; pass < 2; pass++) {
      setZoom(levelFor(el, c, height));
      await nextTick();
    }
    el.scrollIntoView({ block: 'nearest' });
  }

  /** Ctrl/⌘ + wheel (and a trackpad pinch, which browsers report as one) zooms; a plain wheel still scrolls the page. */
  function onWheel(e: WheelEvent): void {
    if (!e.ctrlKey && !e.metaKey) {
      return;
    }
    e.preventDefault();
    setZoom(zoom.value * Math.exp(-e.deltaY / 300), e.clientX);
  }

  function measureAndDraw(): void {
    const el = canvas.value;

    if (!el) {
      return;
    }
    const origin = el.getBoundingClientRect();
    // Client rects are zoomed (in browsers that standardized CSS zoom), the edges are drawn inside the zoomed canvas:
    // measure in its own units.
    const k = origin.width / el.offsetWidth || 1;

    draw({
      // The cards' box, not scrollWidth/scrollHeight: those include the SVG (taller than what it measured), so each
      // redraw of a live run would grow it again.
      w:   el.offsetWidth,
      h:   el.offsetHeight,
      box: (step) => {
        const r = el.querySelector(`[data-step="${ step }"]`)?.getBoundingClientRect();

        return r ? new DOMRect((r.left - origin.left) / k, (r.top - origin.top) / k, r.width / k, r.height / k) : null;
      }
    });
  }

  let frame = 0;
  // One at a time: a hidden tab runs no frames, so they would pile up until it is focused.
  const redraw = () => nextTick(() => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(measureAndDraw);
  });
  let observer: ResizeObserver | null = null;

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

  return {
    pan,
    startPan,
    movePan,
    endPan,
    setZoom,
    fitWidth,
    fitScreen,
    onWheel,
    redraw
  };
}
