import { ref, watchEffect } from 'vue';
import { useStored } from './useStored.ts';

export type ThemePref = 'auto' | 'light' | 'dark';

const media = window.matchMedia('(prefers-color-scheme: dark)');
// index.html reads it too, before Vue starts.
const pref = useStored<ThemePref>('rancher-harness-theme', 'auto');
const systemDark = ref(media.matches);

media.addEventListener('change', (e) => {
  systemDark.value = e.matches;
});

// `auto` leaves data-theme unset, so theme.css follows prefers-color-scheme.
watchEffect(() => {
  if (pref.value === 'auto') {
    delete document.documentElement.dataset.theme;
  } else {
    document.documentElement.dataset.theme = pref.value;
  }
});

export function useTheme() {
  const isDark = () => pref.value === 'dark' || (pref.value === 'auto' && systemDark.value);

  return {
    pref,
    isDark
  };
}
