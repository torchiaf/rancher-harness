import { onBeforeUnmount, onMounted, ref } from 'vue';

export interface RestartInfo { reason: string; since: string; waitingForRuns: number }

/**
 * Follows the harness process: a pending restart (a configuration change waiting for running runs), and the process
 * going away. `down` is `restarting` when the harness announced the restart, `offline` when it stopped without one
 * (e.g. Ctrl+C); the page reloads once a new boot answers. `pollMs` stays below the server's minimum announcement time
 * (DashboardServer.requestRestart), so an announced restart is always seen before the process exits.
 */
export function useServerStatus({ pollMs = 2000, waitMs = 2000 } = {}) {
  const restart = ref<RestartInfo | null>(null);
  const down = ref<'restarting' | 'offline' | null>(null);
  let bootId = '';
  let timer: ReturnType<typeof setTimeout> | undefined;

  async function poll(): Promise<void> {
    try {
      const res = await fetch('api/status', { cache: 'no-store' });

      if (!res.ok) {
        throw new Error(String(res.status));
      }
      const status = await res.json() as { bootId: string; restart: RestartInfo | null };

      if (bootId && status.bootId !== bootId) {
        return location.reload();
      }
      bootId = status.bootId;
      restart.value = status.restart;
      timer = setTimeout(poll, pollMs);
    } catch {
      // The harness is gone (an announced restart, or it was stopped): wait for it to answer again.
      down.value = restart.value ? 'restarting' : 'offline';
      void waitForBoot();
    }
  }

  async function waitForBoot(): Promise<void> {
    try {
      const res = await fetch('healthz', { cache: 'no-store' });
      const health = res.ok ? await res.json() as { bootId?: string } : null;

      if (health?.bootId && health.bootId !== bootId) {
        return location.reload();
      }
      if (health) {
        // Same process (a network blip): carry on.
        down.value = null;
        timer = setTimeout(poll, pollMs);

        return;
      }
    } catch {
      // still down
    }
    timer = setTimeout(waitForBoot, waitMs);
  }

  onMounted(() => void poll());
  onBeforeUnmount(() => clearTimeout(timer));

  return {
    restart,
    down
  };
}
