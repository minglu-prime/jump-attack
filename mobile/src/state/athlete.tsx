import { useSQLiteContext } from 'expo-sqlite';
import Storage from 'expo-sqlite/kv-store';
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';

import { createAthlete, listAthletes, type Athlete } from '@/db/repo';
import { useOptionalSync } from '@/state/sync';

type AthleteContextValue = {
  athletes: Athlete[];
  current: Athlete | null;
  select: (id: number) => void;
  reload: () => Promise<void>;
  error?: string | null;
};

const AthleteContext = createContext<AthleteContextValue | null>(null);

/** The athlete picked last on this phone, so a shared phone opens on whoever used it last, not on the first athlete. */
export const CURRENT_ATHLETE_KEY = 'current-athlete';
const CURRENT_KEY = CURRENT_ATHLETE_KEY;

async function lastPicked(): Promise<number | null> {
  try {
    const v = await Storage.getItem(CURRENT_KEY);
    return v ? Number(v) : null;
  } catch {
    return null;
  }
}

/** Who is being tested. The design's "切换测试对象" switches this. */
export function AthleteProvider({ children }: { children: ReactNode }) {
  const db = useSQLiteContext();
  const epoch = useOptionalSync()?.epoch ?? 0;
  const [athletes, setAthletes] = useState<Athlete[]>([]);
  const [currentId, setCurrentId] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    let rows = await listAthletes(db);
    if (rows.length === 0) {
      await createAthlete(db, '我自己');
      rows = await listAthletes(db);
    }
    return rows;
  }, [db]);

  const reload = useCallback(async () => {
    try {
      const rows = await load();
      setAthletes(rows);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [load]);

  useEffect(() => {
    let alive = true;
    // Both before the first render with athletes, so the screens don't open on the first athlete and then jump.
    Promise.all([load(), lastPicked()])
      .then(([rows, picked]) => {
        if (!alive) return;
        setCurrentId(picked);
        setAthletes(rows);
        setError(null);
      })
      .catch((e) => {
        if (!alive) return;
        console.error('Could not load athletes:', e);
        setError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      alive = false;
    };
  }, [load, epoch]);

  const select = useCallback((id: number) => {
    setCurrentId(id);
    Promise.resolve()
      .then(() => Storage.setItem(CURRENT_KEY, String(id)))
      .catch(() => {});
  }, []);

  const value = useMemo<AthleteContextValue>(() => {
    const current = athletes.find((a) => a.id === currentId) ?? athletes[0] ?? null;
    return { athletes, current, select, reload, error };
  }, [athletes, currentId, select, reload, error]);

  return <AthleteContext.Provider value={value}>{children}</AthleteContext.Provider>;
}

export function useAthlete(): AthleteContextValue {
  const ctx = useContext(AthleteContext);
  if (!ctx) throw new Error('useAthlete must be used inside AthleteProvider');
  return ctx;
}
