import {
  nextTick, onBeforeUnmount, onMounted, watch, type Ref
} from 'vue';

const NAME = 'filter-match';

/**
 * Highlights the occurrences of `query` in the elements under `root` marked `data-match` (the text the filter
 * matches), with the CSS Custom Highlight API (styled by `::highlight(filter-match)`): the DOM is not changed, so Vue's
 * rendering is unaffected. Repaints when the query or the content changes; does nothing in browsers without the API.
 */
export function useTextHighlight(root: Ref<HTMLElement | null>, query: Ref<string>): void {
  const supported = typeof CSS !== 'undefined' && 'highlights' in CSS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let observer: MutationObserver | undefined;

  function paint(): void {
    const q = query.value.trim().toLowerCase();

    CSS.highlights.delete(NAME);
    if (!q || !root.value) {
      return;
    }
    const ranges: Range[] = [];
    // Dialogs (e.g. an agent's settings) are not part of the filtered page.
    const nodes = [...root.value.querySelectorAll('[data-match]')].filter((el) => !el.closest('dialog')).flatMap((el) => {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      const found: Node[] = [];

      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        found.push(n);
      }

      return found;
    });

    for (const node of nodes) {
      const text = node.textContent?.toLowerCase() || '';

      for (let i = text.indexOf(q); i >= 0; i = text.indexOf(q, i + q.length)) {
        const range = new Range();

        range.setStart(node, i);
        range.setEnd(node, i + q.length);
        ranges.push(range);
      }
    }
    if (ranges.length) {
      CSS.highlights.set(NAME, new Highlight(...ranges));
    }
  }
  const schedule = () => {
    clearTimeout(timer);
    timer = setTimeout(paint, 30);
  };

  if (!supported) {
    return;
  }
  watch(query, () => void nextTick(schedule));
  watch(root, (el) => {
    observer?.disconnect();
    if (el) {
      observer = new MutationObserver(schedule);
      observer.observe(el, {
        childList:     true,
        subtree:       true,
        characterData: true
      });
      schedule();
    }
  });
  onMounted(schedule);
  onBeforeUnmount(() => {
    observer?.disconnect();
    clearTimeout(timer);
    CSS.highlights.delete(NAME);
  });
}
