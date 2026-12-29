import { onScopeDispose, ref, watch, type Ref } from 'vue';
import {
  api, fileBase, type ChatMessage, type RunEvent, type RunState
} from '../api.ts';

/**
 * Follows a run over SSE: `state` snapshots, the messages of its chat, and the replayed + live event log.
 * Logs are grouped per file base (`<step>-<iteration>`, `<step>-r<pass>-<iteration>` for reruns); other events form the timeline.
 * `logs` and `events` are deep refs: components receive them as props, so in-place
 * updates must be tracked by the reactive Map/arrays themselves.
 */
export function useRunStream(runId: Ref<string | null>) {
  const run = ref<RunState | null>(null);
  const events = ref<RunEvent[]>([]);
  const logs = ref(new Map<string, string[]>());
  const chat = ref<ChatMessage[]>([]);
  let source: EventSource | null = null;

  const close = () => {
    source?.close();
    source = null;
  };

  watch(runId, (id) => {
    close();
    run.value = null;
    events.value = [];
    logs.value = new Map();
    chat.value = [];
    if (!id) {
      return;
    }

    // The browser reconnects by itself after a lost connection, and the server then sends the whole log again.
    let received = 0;
    let position = 0;

    source = new EventSource(api.eventsUrl(id));
    source.addEventListener('open', () => {
      position = 0;
    });
    source.addEventListener('state', (e) => {
      run.value = JSON.parse((e as MessageEvent).data) as RunState;
    });
    source.addEventListener('chat', (e) => {
      chat.value = JSON.parse((e as MessageEvent).data) as ChatMessage[];
    });
    source.addEventListener('run-event', (e) => {
      if (++position <= received) {
        return;
      }
      received = position;
      const event = JSON.parse((e as MessageEvent).data) as RunEvent;

      if (event.type === 'step.log' && event.step) {
        const key = fileBase(event.step, event.pass, event.iteration);
        const added = String(event.text).replace(/\n$/, '').split('\n');
        const lines = logs.value.get(key);

        if (lines) {
          lines.push(...added);
        } else {
          logs.value.set(key, added);
        }
      } else {
        events.value.push(event);
      }
    });
  }, { immediate: true });

  onScopeDispose(close);

  return {
    run,
    events,
    logs,
    chat
  };
}
