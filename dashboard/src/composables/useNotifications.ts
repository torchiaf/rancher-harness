import { computed, ref } from 'vue';
import { useStored } from './useStored.ts';
import type { RunNotice } from '../notifications.ts';

const supported = 'Notification' in window;
const stored = useStored<'on' | 'off'>('rancher-harness-notifications', 'off');
const on = computed(() => stored.value === 'on');
const permission = ref<NotificationPermission>(supported ? Notification.permission : 'denied');

/** Desktop notifications, as in rancher-ai-ui. The setting is kept per browser; they also need the browser's permission. */
export function useNotifications() {
  function save(value: boolean): void {
    stored.value = value ? 'on' : 'off';
  }

  /** Call it from a click: browsers only ask then. */
  async function askPermission(): Promise<void> {
    if (supported) {
      permission.value = await Notification.requestPermission();
    }
  }

  /** Shows them when they are on and the user is not looking at the page. */
  function notify(notices: RunNotice[], open: (notice: RunNotice) => void): void {
    if (!on.value || permission.value !== 'granted' || (document.hasFocus() && !document.hidden)) {
      return;
    }
    for (const notice of notices) {
      try {
        const n = new Notification(notice.title, {
          body: notice.body,
          tag:  notice.tag,
          icon: 'assets/rancher-cow-dark.svg'
        });

        n.onclick = () => {
          window.focus();
          open(notice);
          n.close();
        };
      } catch {
        // Mobile browsers only allow them from a service worker.
      }
    }
  }

  return {
    on,
    permission,
    save,
    askPermission,
    notify
  };
}
