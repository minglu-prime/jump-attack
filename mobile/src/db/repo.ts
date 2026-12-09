import type { SQLiteDatabase } from 'expo-sqlite';

import { best, getMetric, type MetricDef } from '@/domain/metrics';
import { timingOf, type Timing } from '@/domain/timing';

import { safeJsonObject } from './json';
import { withWriteTx } from './lock';

export type Athlete = {
  id: number;
  name: string;
  body_mass_kg: number | null;
  standing_reach_cm: number | null;
  /** Greater trochanter to tiptoe with the ankle extended. */
  leg_length_cm: number | null;
  /** Greater trochanter height in the 90° squat-jump start. */
  squat_height_cm: number | null;
  /** Null means a regulation 305 cm rim. */
  rim_height_cm: number | null;
  /** How far above the rim the hand must reach to dunk; null means the default. */
  dunk_clearance_cm: number | null;
  /** The dunk goal's date (YYYY-MM-DD), null until set. */
  goal_date?: string | null;
  /** 1 for the sample athlete, which stays on this device and never enters a backup. */
  is_demo?: number;
};

export type Trial = {
  id: number;
  session_id: string;
  value: number;
  flight_ms: number | null;
  fps: number | null;
  takeoff_frame: number | null;
  landing_frame: number | null;
  video_uri: string | null;
  /** Barbell load of a VBT set or a loaded jump. */
  load_kg: number | null;
  /** Per-test extras, e.g. {source: 'health'} or {rom_cm: 55}. */
  detail: Record<string, unknown> | null;
  created_at: string;
};

/** A session's result: its best attempt. */
export type SessionResult = {
  session_id: string;
  metric_code: string;
  started_at: string;
  best: number;
  trials: number;
};

export function newSessionId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export async function listAthletes(db: SQLiteDatabase): Promise<Athlete[]> {
  return db.getAllAsync<Athlete>('SELECT id, name, body_mass_kg, standing_reach_cm, leg_length_cm, squat_height_cm, rim_height_cm, dunk_clearance_cm, goal_date, is_demo FROM athlete ORDER BY id');
}

export async function getAthlete(db: SQLiteDatabase, id: number): Promise<Athlete | null> {
  return db.getFirstAsync<Athlete>('SELECT id, name, body_mass_kg, standing_reach_cm, leg_length_cm, squat_height_cm, rim_height_cm, dunk_clearance_cm, goal_date, is_demo FROM athlete WHERE id = ?', id);
}

export async function createAthlete(db: SQLiteDatabase, name: string): Promise<number> {
  return withWriteTx(db, async () => {
    const r = await db.runAsync('INSERT INTO athlete (name) VALUES (?)', name);
    return r.lastInsertRowId;
  });
}

export async function updateAthlete(db: SQLiteDatabase, a: Athlete): Promise<void> {
  await withWriteTx(db, async () => {
    await db.runAsync(
      'UPDATE athlete SET name = ?, body_mass_kg = ?, standing_reach_cm = ?, leg_length_cm = ?, squat_height_cm = ?, rim_height_cm = ?, dunk_clearance_cm = ?, goal_date = ? WHERE id = ?',
      a.name,
      a.body_mass_kg,
      a.standing_reach_cm,
      a.leg_length_cm,
      a.squat_height_cm,
      a.rim_height_cm,
      a.dunk_clearance_cm,
      a.goal_date ?? null,
      a.id,
    );
  });
}

/** Transaction-local helper for callers already inside `withWriteTx`. */
export async function ensureSessionInTx(db: SQLiteDatabase, sessionId: string, athleteId: number, metricCode: string): Promise<void> {
  await db.runAsync(
    'INSERT OR IGNORE INTO test_session (id, athlete_id, metric_code, started_at) VALUES (?, ?, ?, ?)',
    sessionId,
    athleteId,
    metricCode,
    new Date().toISOString(),
  );
}

/** Creates the session row on first use, so abandoned captures leave nothing behind. */
export async function ensureSession(db: SQLiteDatabase, sessionId: string, athleteId: number, metricCode: string): Promise<void> {
  await withWriteTx(db, () => ensureSessionInTx(db, sessionId, athleteId, metricCode));
}

export type NewTrial = Omit<Trial, 'id' | 'created_at' | 'flight_ms' | 'fps' | 'takeoff_frame' | 'landing_frame' | 'video_uri' | 'load_kg' | 'detail'> &
  Partial<Pick<Trial, 'flight_ms' | 'fps' | 'takeoff_frame' | 'landing_frame' | 'video_uri' | 'load_kg' | 'detail'>>;

/** Transaction-local helper for callers already inside `withWriteTx`. */
export async function addTrialInTx(db: SQLiteDatabase, t: NewTrial): Promise<number> {
  const r = await db.runAsync(
    `INSERT INTO trial (session_id, value, flight_ms, fps, takeoff_frame, landing_frame, video_uri, load_kg, detail)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    t.session_id,
    t.value,
    t.flight_ms ?? null,
    t.fps ?? null,
    t.takeoff_frame ?? null,
    t.landing_frame ?? null,
    t.video_uri ?? null,
    t.load_kg ?? null,
    t.detail ? JSON.stringify(t.detail) : null,
  );
  return r.lastInsertRowId;
}

/** Video marks are stored as frames: take-off/landing for jumps, start/finish for interval tests. */
export async function addTrial(db: SQLiteDatabase, t: NewTrial): Promise<number> {
  return withWriteTx(db, () => addTrialInTx(db, t));
}

/** Transaction-local helper for callers already inside `withWriteTx`. */
export async function deleteTrialInTx(db: SQLiteDatabase, id: number): Promise<void> {
  const row = await db.getFirstAsync<{ session_id: string }>('SELECT session_id FROM trial WHERE id = ?', id);
  await db.runAsync('DELETE FROM trial WHERE id = ?', id);
  // Drop only this trial's session once its last attempt is gone, never touching unrelated empty sessions.
  if (row?.session_id) {
    await db.runAsync('DELETE FROM test_session WHERE id = ? AND NOT EXISTS (SELECT 1 FROM trial WHERE session_id = ?)', row.session_id, row.session_id);
  }
}

export async function deleteTrial(db: SQLiteDatabase, id: number): Promise<void> {
  await withWriteTx(db, () => deleteTrialInTx(db, id));
}

/** Corrects a typed-in attempt. */
export async function updateTrialValue(db: SQLiteDatabase, id: number, value: number): Promise<void> {
  await withWriteTx(db, async () => {
    await db.runAsync('UPDATE trial SET value = ? WHERE id = ?', value, id);
  });
}

/** Folder the app used to copy every marked video into; see media/videos.ts. */
export const SAVED_VIDEO_DIR = '/videos/';

/**
 * Drops references to old non-VBT copies in `/videos/` once deleted. VBT trials (`vbt_%`) keep their video URIs so
 * active bar-path replays are never orphaned by old-video cleanup.
 */
export async function clearSavedVideoUris(db: SQLiteDatabase): Promise<number> {
  return withWriteTx(db, async () => {
    const r = await db.runAsync(
      `UPDATE trial SET video_uri = NULL
       WHERE instr(video_uri, ?) > 0
         AND session_id IN (SELECT id FROM test_session WHERE metric_code NOT LIKE 'vbt_%')`,
      SAVED_VIDEO_DIR,
    );
    return r.changes;
  });
}

/** Video URIs currently referenced by any VBT trial, so cleanup routines can keep those files on disk. */
export async function listVbtVideoUris(db: SQLiteDatabase): Promise<string[]> {
  const rows = await db.getAllAsync<{ video_uri: string }>(
    `SELECT t.video_uri FROM trial t JOIN test_session s ON s.id = t.session_id
     WHERE s.metric_code LIKE 'vbt_%' AND t.video_uri IS NOT NULL`,
  );
  return rows.map((r) => r.video_uri);
}

export async function listTrials(db: SQLiteDatabase, sessionId: string): Promise<Trial[]> {
  const rows = await db.getAllAsync<Omit<Trial, 'detail'> & { detail: string | null; track_data: string | null }>(
    `SELECT t.*, tt.data AS track_data
     FROM trial t
     LEFT JOIN trial_track tt ON tt.trial_id = t.id
     WHERE t.session_id = ?
     ORDER BY t.id`,
    sessionId,
  );
  return rows.map(({ track_data, ...r }) => {
    let detail = r.detail ? safeJsonObject(r.detail, 'trial', r.id, 'detail') : null;
    if (track_data != null) {
      const track = safeJsonObject(track_data, 'trial_track', r.id, 'data');
      detail = { ...(detail ?? {}), track };
    }
    return { ...r, detail };
  });
}

/**
 * One row per session, oldest first, valued by its best attempt (max, or min when lower is better),
 * or by the mean of its attempts for tests scored as a set, like repeated sprints.
 */
export async function listSessionResults(
  db: SQLiteDatabase,
  athleteId: number,
  metricCode: string,
  lowerIsBetter = false,
  aggregate: MetricDef['aggregate'] = 'best',
): Promise<SessionResult[]> {
  if (aggregate === 'top3') {
    const order = lowerIsBetter ? 'ASC' : 'DESC';
    return db.getAllAsync<SessionResult>(
      `WITH filtered AS (
         SELECT id, metric_code, started_at
         FROM test_session
         WHERE athlete_id = ? AND metric_code = ?
       ),
       ranked AS (
         SELECT f.id AS session_id, f.metric_code, f.started_at, t.id AS trial_id, t.value,
                ROW_NUMBER() OVER (PARTITION BY t.session_id ORDER BY t.value ${order}) AS rank
         FROM filtered f
         JOIN trial t ON t.session_id = f.id
       )
       SELECT session_id, metric_code, started_at,
              AVG(CASE WHEN rank <= 3 THEN value END) AS best,
              COUNT(trial_id) AS trials
       FROM ranked
       GROUP BY session_id
       ORDER BY started_at`,
      athleteId,
      metricCode,
    );
  }
  const agg = aggregate === 'mean' ? 'AVG' : lowerIsBetter ? 'MIN' : 'MAX';
  return db.getAllAsync<SessionResult>(
    `SELECT s.id AS session_id, s.metric_code, s.started_at, ${agg}(t.value) AS best, COUNT(t.id) AS trials
     FROM test_session s JOIN trial t ON t.session_id = s.id
     WHERE s.athlete_id = ? AND s.metric_code = ?
     GROUP BY s.id
     ORDER BY s.started_at`,
    athleteId,
    metricCode,
  );
}

export function listMetricResults(db: SQLiteDatabase, athleteId: number, def: MetricDef): Promise<SessionResult[]> {
  return listSessionResults(db, athleteId, def.code, def.lowerIsBetter, def.aggregate);
}

/** Every attempt of every session of a metric, in the order they were recorded, keyed by session. */
export async function listSessionValues(db: SQLiteDatabase, athleteId: number, metricCode: string): Promise<Record<string, number[]>> {
  const rows = await db.getAllAsync<{ session_id: string; value: number }>(
    `SELECT t.session_id, t.value FROM trial t JOIN test_session s ON s.id = t.session_id
     WHERE s.athlete_id = ? AND s.metric_code = ?
     ORDER BY t.id`,
    athleteId,
    metricCode,
  );
  const out: Record<string, number[]> = {};
  for (const r of rows) (out[r.session_id] ??= []).push(r.value);
  return out;
}

/** How each session of a metric was timed (domain/timing.ts), read from its first attempt. */
export async function sessionTimings(db: SQLiteDatabase, athleteId: number, metricCode: string): Promise<Record<string, Timing>> {
  const rows = await db.getAllAsync<{ id: number; session_id: string; detail: string | null }>(
    `SELECT t.id, t.session_id, t.detail FROM trial t JOIN test_session s ON s.id = t.session_id
     WHERE s.athlete_id = ? AND s.metric_code = ?
     ORDER BY t.id`,
    athleteId,
    metricCode,
  );
  const out: Record<string, Timing> = {};
  for (const r of rows) out[r.session_id] ??= timingOf(r.detail ? safeJsonObject(r.detail, 'trial', r.id, 'detail') : null);
  return out;
}

/** Saves a finished multi-attempt test (e.g. all sprints of a repeated-sprint set) in one transaction. */
export async function saveSession(db: SQLiteDatabase, sessionId: string, athleteId: number, metricCode: string, values: number[]): Promise<void> {
  await withWriteTx(db, async () => {
    await ensureSessionInTx(db, sessionId, athleteId, metricCode);
    for (const value of values) {
      await addTrialInTx(db, { session_id: sessionId, value, flight_ms: null, fps: null, takeoff_frame: null, landing_frame: null, video_uri: null });
    }
  });
}

/** Number of sessions per metric, for the history category list. */
export async function sessionCounts(db: SQLiteDatabase, athleteId: number): Promise<Record<string, number>> {
  const rows = await db.getAllAsync<{ metric_code: string; n: number }>(
    `SELECT metric_code, COUNT(*) AS n FROM test_session
     WHERE athlete_id = ? AND id IN (SELECT session_id FROM trial)
     GROUP BY metric_code`,
    athleteId,
  );
  return Object.fromEntries(rows.map((r) => [r.metric_code, r.n]));
}

/**
 * Each metric's most recent non-empty session, valued by its best attempt, for metric codes matching a prefix pattern
 * (e.g. 'sprint_%', 'mob_%'). Keyed by metric code.
 *
 * Translates trailing-`%` prefix patterns to a B-tree range predicate (`>= prefix AND < upper`) and picks only the
 * single newest non-empty session per metric via `ROW_NUMBER()`, avoiding full-history trial scans.
 */
export async function latestResults(db: SQLiteDatabase, athleteId: number, pattern: string): Promise<Record<string, SessionResult>> {
  const prefixMatch = /^([^%]+)%$/.exec(pattern);
  let metricClause: string;
  let metricParams: string[];
  if (prefixMatch) {
    const prefix = prefixMatch[1];
    const upper = prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
    metricClause = 's.metric_code >= ? AND s.metric_code < ?';
    metricParams = [prefix, upper];
  } else {
    metricClause = 's.metric_code LIKE ?';
    metricParams = [pattern];
  }

  const rows = await db.getAllAsync<{ session_id: string; metric_code: string; started_at: string; value: number }>(
    `WITH ranked_sessions AS (
       SELECT s.id AS session_id, s.metric_code, s.started_at,
              ROW_NUMBER() OVER (PARTITION BY s.metric_code ORDER BY s.started_at DESC, s.id DESC) AS rn
       FROM test_session s
       WHERE s.athlete_id = ?
         AND ${metricClause}
         AND EXISTS (SELECT 1 FROM trial t WHERE t.session_id = s.id)
     )
     SELECT rs.session_id, rs.metric_code, rs.started_at, t.value
     FROM ranked_sessions rs
     JOIN trial t ON t.session_id = rs.session_id
     WHERE rs.rn = 1
     ORDER BY rs.metric_code, t.id`,
    athleteId,
    ...metricParams,
  );

  const grouped = new Map<string, { session_id: string; started_at: string; values: number[] }>();
  for (const r of rows) {
    let entry = grouped.get(r.metric_code);
    if (!entry) {
      entry = { session_id: r.session_id, started_at: r.started_at, values: [] };
      grouped.set(r.metric_code, entry);
    }
    entry.values.push(r.value);
  }

  const out: Record<string, SessionResult> = {};
  for (const [code, { session_id, started_at, values }] of grouped) {
    const def = getMetric(code);
    const val = def ? best(def, values)! : Math.max(...values);
    out[code] = { session_id, metric_code: code, started_at, best: val, trials: values.length };
  }
  return out;
}
