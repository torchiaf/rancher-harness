import { ref } from 'vue';

/**
 * Which item (a card, a row) is under the pointer or has the focus, for what is in the page only then:
 * `v-on="pointable(id)"` on the item, `v-if="isPointed(id)"` on its buttons.
 */
export function usePointed() {
  const hovered = ref('');
  const focused = ref('');

  return {
    isPointed: (id: string) => hovered.value === id || focused.value === id,
    pointable: (id: string) => ({
      mouseenter: () => (hovered.value = id),
      mouseleave: () => (hovered.value = ''),
      focusin:    () => (focused.value = id),
      focusout:   ({ currentTarget, relatedTarget }: FocusEvent) => {
        const to = relatedTarget as HTMLElement | null;

        // A dialog opened from the item gives the focus back to it.
        if (!to || !((currentTarget as HTMLElement).contains(to) || to.closest('dialog'))) {
          focused.value = '';
        }
      }
    })
  };
}
