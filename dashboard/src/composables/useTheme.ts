import { ref, watchEffect } from 'vue';

export type ThemePref = 'auto' | 'light' | 'dark';

const KEY = 'rancher-harness-theme';
const media = window.matchMedia('(prefers-color-scheme: dark)');
const pref = ref<ThemePref>((localStorage.getItem(KEY) as ThemePref) || 'auto');
const systemDark = ref(media.matches);

media.addEventListener('change', (e) => {
  systemDark.value = e.matches;
});

// `auto` leaves data-theme unset, so theme.css follows prefers-color-scheme.
watchEffect(() => {
  if (pref.value === 'auto') {
    delete document.documentElement.dataset.theme;
    localStorage.removeItem(KEY);
  } else {
    document.documentElement.dataset.theme = pref.value;
    localStorage.setItem(KEY, pref.value);
  }
});

export function useTheme() {
  const isDark = () => pref.value === 'dark' || (pref.value === 'auto' && systemDark.value);

  return {
    pref,
    isDark
  };
}
