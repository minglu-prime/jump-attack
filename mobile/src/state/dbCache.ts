import type { SQLiteDatabase } from 'expo-sqlite';

import { loadDiagnosis } from '@/db/dunk';
import { listDunkAttempts } from '@/db/dunkAttempts';
import { listPain } from '@/db/pain';
import { listRecoveryDays } from '@/db/recovery';
import type { Athlete } from '@/db/repo';
import type { ISODate } from '@/domain/dates';
import type { DunkDiagnosis } from '@/domain/dunk';
import type { DunkAttempt } from '@/domain/dunkAttempts';
import type { PainEntry } from '@/domain/pain';
import type { RecoveryDay } from '@/domain/recovery';
import { getLang } from '@/i18n';

import { loadTrainingLoads, type NamedLoad } from './load';
import { loadReadiness, loadTraining, type DayReadiness, type TrainingData } from './training';

type CacheEntry = { version: number; syncEpoch: number; lang: string; value: unknown };

type DbCacheBucket = {
  version: number;
  tracked: boolean;
  values: Map<string, CacheEntry>;
};

const DML_RE = /^\s*(?:INSERT|UPDATE|DELETE|REPLACE|ALTER|DROP|CREATE)\b/i;

const buckets = new WeakMap<SQLiteDatabase, DbCacheBucket>();
const globalBuckets = new Set<WeakRef<DbCacheBucket>>();

function invalidateBucket(bucket: DbCacheBucket) {
  bucket.version += 1;
  bucket.values.clear();
}

function attachWriteTracker(db: SQLiteDatabase, bucket: DbCacheBucket) {
  if (bucket.tracked) return;
  bucket.tracked = true;
  try {
    const origRun = db.runAsync?.bind(db);
    if (origRun) {
      db.runAsync = (async (sql: string, ...args: unknown[]) => {
        const mutates = DML_RE.test(sql);
        if (mutates) invalidateBucket(bucket);
        try {
          return await (origRun as (s: string, ...a: unknown[]) => ReturnType<SQLiteDatabase['runAsync']>)(sql, ...args);
        } finally {
          if (mutates) invalidateBucket(bucket);
        }
      }) as SQLiteDatabase['runAsync'];
    }
    const origExec = db.execAsync?.bind(db);
    if (origExec) {
      db.execAsync = (async (sql: string) => {
        const mutates = DML_RE.test(sql);
        if (mutates) invalidateBucket(bucket);
        try {
          return await origExec(sql);
        } finally {
          if (mutates) invalidateBucket(bucket);
        }
      }) as SQLiteDatabase['execAsync'];
    }
  } catch (e) {
    console.warn('Could not attach dbCache write tracker:', e);
    bucket.tracked = false;
  }
}

function getBucket(db: SQLiteDatabase): DbCacheBucket {
  let bucket = buckets.get(db);
  if (!bucket) {
    bucket = { version: 0, tracked: false, values: new Map() };
    buckets.set(db, bucket);
    if (typeof WeakRef === 'function') globalBuckets.add(new WeakRef(bucket));
    attachWriteTracker(db, bucket);
  }
  return bucket;
}

/** Current local mutation version for `db`; increments automatically on every DML/DDL write. */
export function getDbVersion(db: SQLiteDatabase): number {
  return getBucket(db).version;
}

/** Explicitly invalidates cached reads for `db` (or all tracked databases if omitted). */
export function bumpDbVersion(db?: SQLiteDatabase): void {
  if (db) {
    invalidateBucket(getBucket(db));
    return;
  }
  for (const ref of globalBuckets) {
    const b = ref.deref();
    if (!b) globalBuckets.delete(ref);
    else invalidateBucket(b);
  }
}

/** Clears cached values for `db` without changing callers' references. */
export function clearDbCache(db?: SQLiteDatabase): void {
  bumpDbVersion(db);
}

/** Synchronous cache lookup; returns `undefined` on version, `syncEpoch`, or language mismatch. */
export function peekCached<T>(db: SQLiteDatabase, key: string, syncEpoch: number): T | undefined {
  const bucket = getBucket(db);
  const hit = bucket.values.get(key);
  if (!hit || hit.version !== bucket.version || hit.syncEpoch !== syncEpoch || hit.lang !== getLang()) return undefined;
  return hit.value as T;
}

/**
 * Returns a cached value for `(db, key, mutationVersion, syncEpoch, lang)`, never caching errors or reads
 * that raced with a concurrent write.
 */
export function getCached<T>(db: SQLiteDatabase, key: string, syncEpoch: number, loader: () => Promise<T>): Promise<T> {
  const bucket = getBucket(db);
  const lang = getLang();
  const hit = bucket.values.get(key);
  if (hit && hit.version === bucket.version && hit.syncEpoch === syncEpoch && hit.lang === lang) {
    return Promise.resolve(hit.value as T);
  }
  const startVersion = bucket.version;
  return loader().then((value) => {
    if (bucket.version === startVersion && getLang() === lang) {
      bucket.values.set(key, { version: startVersion, syncEpoch, lang, value });
    }
    return value;
  });
}

/** Stable key capturing every profile field that affects diagnosis, goals, or team rankings. */
export function athleteProfileKey(a: Athlete): string {
  return [
    a.id,
    a.name,
    a.is_demo ?? 0,
    a.body_mass_kg ?? '',
    a.standing_reach_cm ?? '',
    a.leg_length_cm ?? '',
    a.squat_height_cm ?? '',
    a.rim_height_cm ?? '',
    a.dunk_clearance_cm ?? '',
    a.goal_date ?? '',
  ].join('|');
}

export function cachedDiagnosis(db: SQLiteDatabase, athlete: Athlete, syncEpoch = 0): Promise<DunkDiagnosis> {
  return getCached(db, `diagnosis:${athleteProfileKey(athlete)}`, syncEpoch, () => loadDiagnosis(db, athlete));
}

export function cachedReadiness(db: SQLiteDatabase, athleteId: number, today: ISODate, syncEpoch = 0): Promise<DayReadiness & { streak: number }> {
  return getCached(db, `readiness:${athleteId}:${today}`, syncEpoch, () => loadReadiness(db, athleteId, today));
}

export function cachedTraining(db: SQLiteDatabase, athleteId: number, syncEpoch = 0): Promise<TrainingData | null> {
  return getCached(db, `training:${athleteId}`, syncEpoch, () => loadTraining(db, athleteId));
}

export function cachedPain(db: SQLiteDatabase, athleteId: number, syncEpoch = 0): Promise<PainEntry[]> {
  return getCached(db, `pain:${athleteId}`, syncEpoch, () => listPain(db, athleteId));
}

export function cachedTrainingLoads(db: SQLiteDatabase, athleteId: number, syncEpoch = 0): Promise<NamedLoad[]> {
  return getCached(db, `loads:${athleteId}`, syncEpoch, () => loadTrainingLoads(db, athleteId));
}

export function cachedDunkAttempts(db: SQLiteDatabase, athleteId: number, syncEpoch = 0): Promise<DunkAttempt[]> {
  return getCached(db, `attempts:${athleteId}`, syncEpoch, () => listDunkAttempts(db, athleteId));
}

export function cachedRecoveryDays(db: SQLiteDatabase, athleteId: number, syncEpoch = 0): Promise<RecoveryDay[]> {
  return getCached(db, `recovery:${athleteId}`, syncEpoch, () => listRecoveryDays(db, athleteId));
}
