import type { SQLiteDatabase } from 'expo-sqlite';
import Storage from 'expo-sqlite/kv-store';

import { deleteDemoAthlete, ensureDemoAthlete } from '@/db/demo';
import { listAthletes } from '@/db/repo';

import { CURRENT_ATHLETE_KEY } from './athlete';

/** Who to show again when demo mode is left. Kept only while demo mode is on. */
export const DEMO_RETURN_KEY = 'demo-return-athlete';

export type Kv = {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
};

const storage: Kv = {
  getItem: (k) => Storage.getItem(k),
  setItem: (k, v) => Storage.setItem(k, v),
  removeItem: (k) => Storage.removeItem(k),
};

function idOf(raw: string | null): number | null {
  if (raw == null || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

/**
 * Opens the sample athlete and remembers who was selected, so exit can come back here.
 * A second call while already viewing the sample athlete does not overwrite that memory.
 */
export async function enterDemoMode(db: SQLiteDatabase, kv: Kv = storage): Promise<number> {
  const athletes = await listAthletes(db);
  const currentId = idOf(await kv.getItem(CURRENT_ATHLETE_KEY));
  const onDemo = athletes.some((a) => a.id === currentId && a.is_demo === 1);
  if (!onDemo && (await kv.getItem(DEMO_RETURN_KEY)) == null) {
    const real = athletes.find((a) => a.id === currentId && a.is_demo !== 1) ?? athletes.find((a) => a.is_demo !== 1);
    if (real) await kv.setItem(DEMO_RETURN_KEY, String(real.id));
  }
  const id = await ensureDemoAthlete(db);
  await kv.setItem(CURRENT_ATHLETE_KEY, String(id));
  return id;
}

/**
 * Leaves demo mode. The previously selected real athlete is selected again; with `clear`, the sample
 * athlete is deleted first. Someone who was already on a real athlete stays there.
 */
export async function exitDemoMode(db: SQLiteDatabase, kv: Kv = storage, opts?: { clear?: boolean }): Promise<number | null> {
  const currentId = idOf(await kv.getItem(CURRENT_ATHLETE_KEY));
  if (opts?.clear) await deleteDemoAthlete(db);
  const back = idOf(await kv.getItem(DEMO_RETURN_KEY));
  await kv.removeItem(DEMO_RETURN_KEY);
  const athletes = await listAthletes(db);
  const stillHere = athletes.find((a) => a.id === currentId && a.is_demo !== 1);
  const id = stillHere?.id ?? athletes.find((a) => a.id === back && a.is_demo !== 1)?.id ?? athletes.find((a) => a.is_demo !== 1)?.id ?? null;
  if (id != null) await kv.setItem(CURRENT_ATHLETE_KEY, String(id));
  else await kv.removeItem(CURRENT_ATHLETE_KEY);
  return id;
}
