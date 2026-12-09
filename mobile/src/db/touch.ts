import type { SQLiteDatabase } from 'expo-sqlite';

import { roundTo } from '@/domain/interval';
import { APPROACH_TOUCH } from '@/domain/metrics';
import { TOUCH_BEST_OF, touchError, touchOffset, videoReadError, WALL_READ_ERROR_CM, type Calibration } from '@/domain/touch';

import { safeJsonObject } from './json';
import { withWriteTx } from './lock';

type TouchDetail = { source?: string; jump_cm?: number; standing_reach_cm?: number; touched_cm?: number; offset_cm?: number };
type TouchTrial = { id: number; session_id: string; started_at: string; value: number; detail: TouchDetail };

export type TouchSummary = {
  results: { session_id: string; started_at: string; best: number; trials: number }[];
  touchOffsetCm: number | null;
  approachMethod: 'wall' | 'video' | null;
  approachSpread: { jumps: number; errorCm: number | null } | null;
};

/** Every approach-touch attempt, oldest first. */
async function listTouchTrials(db: SQLiteDatabase, athleteId: number): Promise<TouchTrial[]> {
  const rows = await db.getAllAsync<{ id: number; session_id: string; started_at: string; value: number; detail: string | null }>(
    `SELECT t.id, t.session_id, s.started_at, t.value, t.detail FROM trial t JOIN test_session s ON s.id = t.session_id
     WHERE s.athlete_id = ? AND s.metric_code = ?
     ORDER BY s.started_at, t.id`,
    athleteId,
    APPROACH_TOUCH.code,
  );
  return rows.map((r) => ({ ...r, detail: safeJsonObject<TouchDetail>(r.detail, 'trial', r.id, 'detail') }));
}

/**
 * Reads approach-touch history once and computes session top-3 means, calibration offset, latest method and spread
 * together (replacing 4 separate queries in `loadDunkInputs`).
 */
export async function loadTouchSummary(db: SQLiteDatabase, athleteId: number): Promise<TouchSummary> {
  const trials = await listTouchTrials(db, athleteId);
  const bySession = new Map<string, { started_at: string; values: number[] }>();
  for (const t of trials) {
    let entry = bySession.get(t.session_id);
    if (!entry) {
      entry = { started_at: t.started_at, values: [] };
      bySession.set(t.session_id, entry);
    }
    entry.values.push(t.value);
  }
  const results: TouchSummary['results'] = [];
  for (const [session_id, { started_at, values }] of bySession) {
    const top = values.length <= TOUCH_BEST_OF ? values : [...values].sort((a, b) => b - a).slice(0, TOUCH_BEST_OF);
    const sum = top.reduce((a, b) => a + b, 0);
    results.push({ session_id, started_at, best: sum / top.length, trials: values.length });
  }

  const cals = calibrations(trials);
  const touchOffsetCm = touchOffset(cals);
  const best = latestBest(trials);
  if (!best.length) {
    return { results, touchOffsetCm, approachMethod: null, approachSpread: null };
  }
  const isVideo = best.some(videoOnly);
  const approachMethod: 'wall' | 'video' = isVideo ? 'video' : 'wall';
  const read = isVideo ? videoReadError(cals) : WALL_READ_ERROR_CM;
  const { n, errorCm } = touchError(
    best.map((t) => t.value),
    read,
  );
  return { results, touchOffsetCm, approachMethod, approachSpread: { jumps: n, errorCm } };
}

const calibrations = (trials: TouchTrial[]): Calibration[] =>
  trials.flatMap(({ detail: d }) =>
    d.touched_cm != null && d.jump_cm != null && d.standing_reach_cm != null ? [{ touchedCm: d.touched_cm, reachCm: d.standing_reach_cm, jumpCm: d.jump_cm }] : [],
  );

/** The athlete's gap between a wall reading and the video estimate (domain/touch.ts), or null before any calibration. */
export async function touchOffsetFor(db: SQLiteDatabase, athleteId: number): Promise<number | null> {
  return touchOffset(calibrations(await listTouchTrials(db, athleteId)));
}

/**
 * Re-values every filmed touch without a wall reading as standing reach + jump + the current offset, so earlier
 * touches move onto the same scale when a new calibration comes in. Returns the offset.
 */
export async function recalibrateTouches(db: SQLiteDatabase, athleteId: number): Promise<number | null> {
  return withWriteTx(db, async () => {
    const trials = await listTouchTrials(db, athleteId);
    const offset = touchOffset(calibrations(trials));
    for (const { id, detail: d } of trials) {
      if (d.touched_cm != null || d.jump_cm == null || d.standing_reach_cm == null) continue;
      const { offset_cm: _old, ...rest } = d;
      const detail = offset != null ? { ...rest, offset_cm: offset } : rest;
      await db.runAsync('UPDATE trial SET value = ?, detail = ? WHERE id = ?', roundTo(d.standing_reach_cm + d.jump_cm + (offset ?? 0), 1), JSON.stringify(detail), id);
    }
    return offset;
  });
}

/**
 * How the latest touch was measured: read off a wall or backboard (typed in, or filmed with a wall reading), or
 * only estimated from video. Null without any touch.
 */
export async function latestTouchMethod(db: SQLiteDatabase, athleteId: number): Promise<'wall' | 'video' | null> {
  const best = latestBest(await listTouchTrials(db, athleteId));
  if (!best.length) return null;
  return best.some(videoOnly) ? 'video' : 'wall';
}

const videoOnly = (t: TouchTrial) => t.detail.source === 'video' && t.detail.touched_cm == null;

/** The attempts the latest session's result is made of: its best {@link TOUCH_BEST_OF}. */
function latestBest(trials: TouchTrial[]): TouchTrial[] {
  const last = trials.at(-1);
  if (!last) return [];
  return trials
    .filter((t) => t.session_id === last.session_id)
    .sort((a, b) => b.value - a.value)
    .slice(0, TOUCH_BEST_OF);
}

/**
 * How sure the latest approach touch is: how many jumps make it and its 95 % range. A wall reading is off by
 * {@link WALL_READ_ERROR_CM}; a video estimate by the spread of this athlete's calibrations, unknown before two.
 */
export async function latestTouchSpread(db: SQLiteDatabase, athleteId: number): Promise<{ jumps: number; errorCm: number | null } | null> {
  const trials = await listTouchTrials(db, athleteId);
  const best = latestBest(trials);
  if (!best.length) return null;
  const read = best.some(videoOnly) ? videoReadError(calibrations(trials)) : WALL_READ_ERROR_CM;
  const { n, errorCm } = touchError(
    best.map((t) => t.value),
    read,
  );
  return { jumps: n, errorCm };
}
