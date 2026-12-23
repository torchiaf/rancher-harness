import { computed, ref, type Ref } from 'vue';

function parse<T>(saved: string | null, fallback: T): T {
  if (saved === null || typeof fallback === 'string') {
    return (saved ?? fallback) as T;
  }
  try {
    return (JSON.parse(saved) || fallback) as T;
  } catch {
    return fallback;
  }
}

/** A ref kept in this browser (localStorage), so it survives a reload. Shared by components when made outside of them. */
export function useStored<T extends string | number | object>(key: string, fallback: T): Ref<T> {
  const value = ref(parse(localStorage.getItem(key), fallback)) as Ref<T>;

  return computed({
    get: () => value.value,
    set: (next) => {
      value.value = next;
      localStorage.setItem(key, typeof next === 'string' ? next : JSON.stringify(next));
    }
  });
}
