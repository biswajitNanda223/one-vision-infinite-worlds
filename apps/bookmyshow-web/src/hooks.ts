import { useCallback, useEffect, useRef, useState } from "react";

export interface Async<T> {
  data: T | undefined;
  error: unknown;
  loading: boolean;
  reload: () => void;
}

interface Settled<T> {
  key: string;
  tick: number;
  data: T | undefined;
  error: unknown;
}

/**
 * Load something when `key` changes (or `reload()` is called); ignore results from superseded
 * requests. `loading` is DERIVED (nothing settled yet for the current key/tick) rather than set
 * from inside the effect, so there is no synchronous setState-in-effect and no cascading render.
 * Data from a previous KEY is never shown (wrong city/movie); data from a previous TICK is kept
 * while reloading, so a refresh does not flicker.
 */
export function useAsync<T>(load: () => Promise<T>, key: string): Async<T> {
  const [settled, setSettled] = useState<Settled<T> | null>(null);
  const [tick, setTick] = useState(0);
  const loader = useRef(load);
  useEffect(() => {
    loader.current = load;
  });
  useEffect(() => {
    let current = true;
    loader.current().then(
      (data) => current && setSettled({ key, tick, data, error: undefined }),
      // Keep the last good data for this key: one failed poll must not blank a screen the user is using.
      (error: unknown) =>
        current &&
        setSettled((prev) => ({
          key,
          tick,
          data: prev?.key === key ? prev.data : undefined,
          error,
        })),
    );
    return () => {
      current = false;
    };
  }, [key, tick]);
  const sameKey = settled?.key === key;
  return {
    data: sameKey ? settled.data : undefined,
    error: sameKey ? settled.error : undefined,
    loading: !(sameKey && settled.tick === tick),
    reload: useCallback(() => setTick((t) => t + 1), []),
  };
}

/** `Date.now()` that re-renders every `ms`. */
export function useNow(ms = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(id);
  }, [ms]);
  return now;
}

/** Run `fn` every `ms` while the tab is visible and `enabled`. */
export function usePolling(fn: () => void, ms: number, enabled: boolean): void {
  const saved = useRef(fn);
  useEffect(() => {
    saved.current = fn;
  });
  useEffect(() => {
    if (!enabled) return;
    const id = setInterval(() => {
      if (document.visibilityState === "visible") saved.current();
    }, ms);
    return () => clearInterval(id);
  }, [ms, enabled]);
}

export function useHashRoute(): string {
  const [hash, setHash] = useState(() => window.location.hash);
  useEffect(() => {
    const on = (): void => setHash(window.location.hash);
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  return hash;
}

/** localStorage that survives private-mode / blocked-storage browsers. */
export function useStored(key: string, initial: string): [string, (v: string) => void] {
  const read = (): string => {
    try {
      return window.localStorage.getItem(key) ?? initial;
    } catch {
      return initial;
    }
  };
  const [value, setValue] = useState(read);
  return [
    value,
    (v: string) => {
      setValue(v);
      try {
        window.localStorage.setItem(key, v);
      } catch {
        /* storage unavailable: keep in memory only */
      }
    },
  ];
}
