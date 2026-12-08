import type { SQLiteDatabase } from 'expo-sqlite';

import { ATHLETE_FORMAT, type AthleteFile } from '@/domain/backup';
import { buildDemoAthlete } from '@/domain/demoAthlete';
import { toISODate } from '@/domain/dates';

import { importAthlete } from './athleteData';
import { withWriteTx } from './lock';
import { LATEST_VERSION } from './migrations';
import { listAthletes, type Athlete } from './repo';

const opening = new WeakMap<SQLiteDatabase, Promise<number>>();

/** The sample athlete already on this phone, if someone has opened demo mode before. */
export async function findDemoAthlete(db: SQLiteDatabase): Promise<Athlete | null> {
  return (await listAthletes(db)).find((a) => a.is_demo === 1) ?? null;
}

/**
 * Inserts the sample athlete next to whoever is already here, or returns the one already inserted.
 * Goes through `importAthlete` with `keepExisting`, so the empty default athlete is not deleted and
 * `restoreBackup` is never called.
 */
export function ensureDemoAthlete(db: SQLiteDatabase): Promise<number> {
  const pending = opening.get(db);
  if (pending) return pending;
  const run = insertDemo(db).finally(() => opening.delete(db));
  opening.set(db, run);
  return run;
}

async function insertDemo(db: SQLiteDatabase): Promise<number> {
  const existing = await findDemoAthlete(db);
  if (existing) return existing.id;
  const built = buildDemoAthlete(toISODate(new Date()));
  const file: AthleteFile = {
    format: ATHLETE_FORMAT,
    schema_version: LATEST_VERSION,
    exported_at: new Date().toISOString(),
    tables: built.tables,
  };
  const imported = await importAthlete(db, file, { keepExisting: true });
  if (!imported.ok) throw new Error(imported.problem);
  return imported.athleteId;
}

/** Removes the sample athlete and, by the foreign keys, everything recorded for them. Real athletes stay. */
export async function deleteDemoAthlete(db: SQLiteDatabase): Promise<void> {
  await withWriteTx(
    db,
    async () => {
      await db.execAsync('PRAGMA foreign_keys = ON');
      await db.runAsync('DELETE FROM athlete WHERE is_demo = 1');
    },
    { bumpDirty: false },
  );
}
