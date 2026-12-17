import { onScopeDispose, ref } from 'vue';

const now = ref(Date.now());
let users = 0;
let timer: ReturnType<typeof setInterval> | undefined;

/** A shared reactive clock (1s) for live durations; stops when no component uses it. */
export function useNow() {
  if (users++ === 0) {
    timer = setInterval(() => (now.value = Date.now()), 1000);
  }
  onScopeDispose(() => {
    if (--users === 0) {
      clearInterval(timer);
    }
  });

  return now;
}
