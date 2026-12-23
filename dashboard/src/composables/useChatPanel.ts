import { computed, watch, type Ref } from 'vue';
import { useStored } from './useStored.ts';
import { openQuestions, type ChatMessage, type RunState } from '../api.ts';

/** `asked`: the last question that opened it. `readAt`: when the user closed it, having read what was there. */
interface PanelState { open: boolean; asked?: string; readAt?: string }

const MAX_RUNS = 100;

/**
 * Whether the chat of the open run is shown, and how many of its messages are new. Each run has its own: closed until
 * the user opens it, or an agent asks them something.
 */
export function useChatPanel(run: Ref<RunState | null>, messages: Ref<ChatMessage[]>) {
  const panels = useStored<Record<string, PanelState>>('rancher-harness-chats', {});
  const panel = computed<PanelState>(() => panels.value[run.value?.id || ''] || { open: false });

  const open = computed(() => panel.value.open);
  const waiting = computed(() => (run.value ? openQuestions(run.value)[0]?.id : undefined));
  /** When each reply came. The questions need no badge: they open the chat. */
  const received = computed(() => messages.value.filter((m) => m.status === 'done' || m.status === 'failed').map((m) => m.at));
  const unread = computed(() => (open.value ? 0 : received.value.filter((at) => at > (panel.value.readAt || '')).length));

  function update(id: string, patch: Partial<PanelState>): void {
    const { [id]: current = { open: false }, ...others } = panels.value;

    panels.value = {
      ...Object.fromEntries(Object.entries(others).slice(1 - MAX_RUNS)),
      [id]: {
        ...current,
        ...patch
      }
    };
  }

  /** Also for a run that is not the open one yet. */
  function show(id: string): void {
    update(id, { open: true });
  }

  function toggle(): void {
    const { id } = run.value!;

    if (!open.value) {
      return show(id);
    }
    update(id, {
      open:   false,
      // Not only the time: the clock of the server may be ahead.
      readAt: [new Date().toISOString(), ...received.value].sort().at(-1)
    });
  }

  watch(waiting, (question) => {
    if (question && question !== panel.value.asked) {
      update(run.value!.id, {
        open:  true,
        asked: question
      });
    }
  }, { immediate: true });

  return {
    open,
    unread,
    show,
    toggle
  };
}
