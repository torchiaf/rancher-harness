import { computed, ref } from 'vue';

export type View = 'runs' | 'pipeline' | 'agents' | 'state' | 'settings';

const hash = ref(location.hash);

window.addEventListener('hashchange', () => {
  hash.value = location.hash;
});

/** Minimal hash router: `#/runs/<id>`, `#/pipeline`, `#/agents[/<name>]`, `#/state` and `#/settings` (`#/harnesses` still opens agents). */
export function useRoute() {
  const view = computed<View>(() => {
    if (hash.value.startsWith('#/agents') || hash.value.startsWith('#/harnesses')) {
      return 'agents';
    }
    if (hash.value.startsWith('#/state')) {
      return 'state';
    }
    if (hash.value.startsWith('#/settings')) {
      return 'settings';
    }
    if (hash.value.startsWith('#/pipeline')) {
      return 'pipeline';
    }

    return 'runs';
  });
  const runId = computed(() => hash.value.match(/^#\/runs\/([\w-]+)/)?.[1] ?? null);
  const agentName = computed(() => hash.value.match(/^#\/agents\/([\w-]+)/)?.[1] ?? null);

  return {
    view,
    runId,
    agentName,
    openRun:       (id: string, { replace = false } = {}) => {
      if (replace) {
        location.replace(`#/runs/${ id }`);
      } else {
        location.hash = `#/runs/${ id }`;
      }
    },
    openPipeline:  () => (location.hash = '#/pipeline'),
    openAgents:    () => (location.hash = '#/agents'),
    openState:     () => (location.hash = '#/state'),
    openSettings:  () => (location.hash = '#/settings'),
    openRuns:      (id?: string | null) => (location.hash = id ? `#/runs/${ id }` : '#/runs')
  };
}
