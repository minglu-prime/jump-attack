import { useFocusEffect } from 'expo-router';
import type { SQLiteDatabase } from 'expo-sqlite';
import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';

import { getCached, peekCached } from './dbCache';

type LoadOptions<T> = {
  /** Skip loading while false (e.g. athlete not ready yet). */
  enabled?: boolean;
  /** Changing this immediately clears stale data (e.g. athlete switch) so athlete B never sees athlete A's data. */
  scopeKey: string | number | null;
  /** Optional dbCache key; when provided with `db`, clean focus revisits return cached data with 0 DB queries. */
  cacheKey?: string | null;
  db?: SQLiteDatabase;
  syncEpoch?: number;
  load: () => Promise<T>;
  /** Subscribe via `useFocusEffect` (default true) or plain `useEffect` (false). */
  focus?: boolean;
};

export type AsyncLoadState<T> = {
  data: T | null;
  loading: boolean;
  error: string | null;
  reload: () => void;
  setData: Dispatch<SetStateAction<T | null>>;
};

type InternalState<T> = {
  scope: string | number | null;
  value: T | null;
  error: string | null;
};

/**
 * Shared async loader with request-sequence race guard (`seqRef`), unmount cancellation (`alive`),
 * synchronous scope isolation (clears stale data on athlete switch), and optional `dbCache` integration.
 */
export function useAsyncLoad<T>({
  enabled = true,
  scopeKey,
  cacheKey = null,
  db,
  syncEpoch = 0,
  load,
  focus = true,
}: LoadOptions<T>): AsyncLoadState<T> {
  const [state, setState] = useState<InternalState<T>>({ scope: scopeKey, value: null, error: null });
  const seqRef = useRef(0);
  const aliveRef = useRef(true);
  const loadRef = useRef(load);
  const committedRef = useRef(state);

  useEffect(() => {
    loadRef.current = load;
  }, [load]);

  useEffect(() => {
    committedRef.current = state;
  }, [state]);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const run = useCallback(
    (force = false) => {
      if (!enabled || scopeKey == null) return;
      if (!force && db && cacheKey) {
        const hit = peekCached<T>(db, cacheKey, syncEpoch);
        if (hit !== undefined) {
          const cur = committedRef.current;
          if (cur.scope === scopeKey && cur.value === hit && cur.error === null) return;
          const seq = ++seqRef.current;
          void Promise.resolve(hit).then((value) => {
            if (!aliveRef.current || seq !== seqRef.current) return;
            setState({ scope: scopeKey, value, error: null });
          });
          return;
        }
      }
      const seq = ++seqRef.current;
      const promise = !force && db && cacheKey ? getCached(db, cacheKey, syncEpoch, () => loadRef.current()) : loadRef.current();
      promise.then(
        (value) => {
          if (!aliveRef.current || seq !== seqRef.current) return;
          setState({ scope: scopeKey, value, error: null });
        },
        (e) => {
          if (!aliveRef.current || seq !== seqRef.current) return;
          setState({ scope: scopeKey, value: null, error: String(e) });
        },
      );
    },
    [enabled, scopeKey, cacheKey, db, syncEpoch],
  );

  const onFocus = useCallback(() => {
    if (!focus) return;
    run(false);
  }, [focus, run]);

  useFocusEffect(onFocus);

  useEffect(() => {
    if (focus) return;
    run(false);
  }, [focus, run]);

  const reload = useCallback(() => {
    run(true);
  }, [run]);

  const setData: Dispatch<SetStateAction<T | null>> = useCallback(
    (updater) => {
      setState((prev) => {
        const base = prev.scope === scopeKey ? prev.value : null;
        const next = typeof updater === 'function' ? (updater as (v: T | null) => T | null)(base) : updater;
        return { scope: scopeKey, value: next, error: null };
      });
    },
    [scopeKey],
  );

  const sameScope = state.scope === scopeKey;
  const data = sameScope ? state.value : null;
  const error = sameScope ? state.error : null;
  const loading = enabled && scopeKey != null && data === null && error === null;
  return { data, loading, error, reload, setData };
}
