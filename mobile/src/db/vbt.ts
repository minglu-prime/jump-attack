import type { SQLiteDatabase } from 'expo-sqlite';

import type { PackedTrack } from '@/domain/barPath';
import { daysBetween, toISODate, type ISODate } from '@/domain/dates';
import { SQUAT_1RM } from '@/domain/metrics';
import { checkedOneRm, MVT, type LvProfile, type OneRmProblem } from '@/domain/vbt';

import { safeJsonObject } from './json';
import { withWriteTx } from './lock';
import { addTrialInTx, ensureSessionInTx, listSessionResults } from './repo';

/** One logged VBT set: a trial whose value is the mean velocity. */
export type VbtSet = {
  id: number;
  session_id: string;
  started_at: string;
  load: number;
  v: number;
  reps: number | null;
  repV: number[] | null;
  videoUri?: string | null;
  plateCm?: number | null;
  /** True when a packed trajectory exists (either in `trial_track` or legacy `trial.detail.track`). */
  hasTrack?: boolean;
  /** Kept optional for callers that hydrate a track; `listVbtSets` leaves it unset by default. */
  track?: PackedTrack | null;
};

type VbtDetail = { reps?: number; rep_v?: number[]; plate_cm?: number; has_track?: boolean; track?: PackedTrack };

export async function listVbtSets(db: SQLiteDatabase, athleteId: number, code: string): Promise<VbtSet[]> {
  const rows = await db.getAllAsync<{
    id: number;
    session_id: string;
    started_at: string;
    load_kg: number | null;
    value: number;
    video_uri: string | null;
    detail: string | null;
    has_track_row: number;
  }>(
    `SELECT t.id, t.session_id, s.started_at, t.load_kg, t.value, t.video_uri, t.detail,
            EXISTS (SELECT 1 FROM trial_track tt WHERE tt.trial_id = t.id) AS has_track_row
     FROM trial t JOIN test_session s ON s.id = t.session_id
     WHERE s.athlete_id = ? AND s.metric_code = ?
     ORDER BY s.started_at, t.id`,
    athleteId,
    code,
  );
  return rows.map((r) => {
    const detail = safeJsonObject<VbtDetail>(r.detail, 'trial', r.id, 'detail');
    const hasTrack = r.has_track_row === 1 || detail.has_track === true || detail.track != null;
    return {
      id: r.id,
      session_id: r.session_id,
      started_at: r.started_at,
      load: r.load_kg ?? 0,
      v: r.value,
      reps: detail.reps ?? null,
      repV: detail.rep_v ?? null,
      ...(r.video_uri ? { videoUri: r.video_uri } : {}),
      ...(detail.plate_cm != null ? { plateCm: detail.plate_cm } : {}),
      ...(hasTrack ? { hasTrack: true } : {}),
    };
  });
}

export type VbtTrialRecord = {
  id: number;
  sessionId: string;
  lift: string;
  startedAt: string;
  load: number;
  v: number;
  videoUri: string | null;
  plateCm: number | null;
  track: PackedTrack | null;
};

function parseTrack(raw: string | null, trialId: number): PackedTrack | null {
  if (!raw) return null;
  const parsed = safeJsonObject<PackedTrack>(raw, 'trial_track', trialId, 'data');
  return Array.isArray(parsed.s) ? (parsed as PackedTrack) : null;
}

export async function getVbtTrial(db: SQLiteDatabase, trialId: number): Promise<VbtTrialRecord | null> {
  const row = await db.getFirstAsync<{
    id: number;
    session_id: string;
    metric_code: string;
    started_at: string;
    load_kg: number | null;
    value: number;
    video_uri: string | null;
    detail: string | null;
    track_data: string | null;
  }>(
    `SELECT t.id, t.session_id, s.metric_code, s.started_at, t.load_kg, t.value, t.video_uri, t.detail,
            tt.data AS track_data
     FROM trial t
     JOIN test_session s ON s.id = t.session_id
     LEFT JOIN trial_track tt ON tt.trial_id = t.id
     WHERE t.id = ?`,
    trialId,
  );
  if (!row) return null;
  const detail = safeJsonObject<VbtDetail>(row.detail, 'trial', row.id, 'detail');
  const track = parseTrack(row.track_data, row.id) ?? detail.track ?? null;
  return {
    id: row.id,
    sessionId: row.session_id,
    lift: row.metric_code,
    startedAt: row.started_at,
    load: row.load_kg ?? 0,
    v: row.value,
    videoUri: row.video_uri,
    plateCm: detail.plate_cm ?? null,
    track,
  };
}

export async function addVbtSet(
  db: SQLiteDatabase,
  athleteId: number,
  sessionId: string,
  code: string,
  set: {
    load: number;
    v: number;
    reps: number | null;
    /** Typed in, tracked from video, copied from the VBTgo app, or read from a screenshot via Gemini. */
    source: 'manual' | 'video' | 'vbtgo' | 'screenshot';
    romCm?: number;
    /** Mean velocity of every rep, in order, when known. */
    repV?: number[];
    /** Mean propulsive velocity of every rep, in order, when known. */
    repMpv?: number[];
    peakV?: number;
    videoUri?: string;
    plateCm?: number;
    track?: PackedTrack;
  },
): Promise<number> {
  return withWriteTx(db, async () => {
    await ensureSessionInTx(db, sessionId, athleteId, code);
    const trialId = await addTrialInTx(db, {
      session_id: sessionId,
      value: set.v,
      load_kg: set.load,
      video_uri: set.videoUri,
      detail: {
        source: set.source,
        ...(set.reps != null ? { reps: set.reps } : {}),
        ...(set.romCm != null ? { rom_cm: set.romCm } : {}),
        ...(set.repV ? { rep_v: set.repV } : {}),
        ...(set.repMpv ? { rep_mpv: set.repMpv } : {}),
        ...(set.peakV != null ? { peak_v: set.peakV } : {}),
        ...(set.plateCm != null ? { plate_cm: set.plateCm } : {}),
        ...(set.track ? { has_track: true } : {}),
      },
    });
    if (set.track) {
      await db.runAsync('INSERT INTO trial_track (trial_id, data) VALUES (?, ?)', trialId, JSON.stringify(set.track));
    }
    return trialId;
  });
}

export type LiftEstimate = { profile: LvProfile; oneRm: number | null; problem: OneRmProblem | null; sessionId: string; startedAt: string };

type SessionGroup = { sessionId: string; startedAt: string; points: { load: number; v: number }[] };

function groupSessions(sets: VbtSet[]): SessionGroup[] {
  const bySession = new Map<string, SessionGroup>();
  for (const s of sets) {
    if (s.load <= 0) continue;
    let group = bySession.get(s.session_id);
    if (!group) {
      group = { sessionId: s.session_id, startedAt: s.started_at, points: [] };
      bySession.set(s.session_id, group);
    }
    group.points.push({ load: s.load, v: s.v });
  }
  return [...bySession.values()];
}

/** Every session's load-velocity profile, oldest first, with the 1RM it implies when the profile is good enough. */
export function sessionEstimates(sets: VbtSet[], code: string): LiftEstimate[] {
  const mvt = MVT[code];
  const out: LiftEstimate[] = [];
  for (const g of groupSessions(sets)) {
    const est = checkedOneRm(g.points, mvt);
    if (est) out.push({ ...est, sessionId: g.sessionId, startedAt: g.startedAt });
  }
  return out;
}

/**
 * The load-velocity profile from the most recent session that has one (sets at two or more loads,
 * usually the warm-up), with the 1RM it implies for lifts that have a minimum velocity threshold, if the
 * profile passes the checks in `checkedOneRm`.
 */
export function latestEstimate(sets: VbtSet[], code: string): LiftEstimate | null {
  const groups = groupSessions(sets);
  const mvt = MVT[code];
  for (let i = groups.length - 1; i >= 0; i--) {
    const g = groups[i];
    const est = checkedOneRm(g.points, mvt);
    if (est) return { ...est, sessionId: g.sessionId, startedAt: g.startedAt };
  }
  return null;
}

/** The most recent 1RM estimate that passed its checks, which may be from an earlier session than `latestEstimate`. */
export function latestOneRm(sets: VbtSet[], code: string): LiftEstimate | null {
  const groups = groupSessions(sets);
  const mvt = MVT[code];
  for (let i = groups.length - 1; i >= 0; i--) {
    const g = groups[i];
    const est = checkedOneRm(g.points, mvt);
    if (est?.oneRm != null) return { ...est, sessionId: g.sessionId, startedAt: g.startedAt };
  }
  return null;
}

export type Tested1rm = { kg: number; at: string };

/** Back-squat 1RMs the athlete actually lifted, oldest first. */
export async function listTested1rm(db: SQLiteDatabase, athleteId: number): Promise<Tested1rm[]> {
  return (await listSessionResults(db, athleteId, SQUAT_1RM.code)).map((r) => ({ kg: r.best, at: r.started_at }));
}

export async function addTested1rm(db: SQLiteDatabase, athleteId: number, sessionId: string, kg: number): Promise<void> {
  await withWriteTx(db, async () => {
    await ensureSessionInTx(db, sessionId, athleteId, SQUAT_1RM.code);
    await addTrialInTx(db, { session_id: sessionId, value: kg, detail: { source: 'tested' } });
  });
}

/** A lifted 1RM older than this no longer stands in for today's strength. */
export const TESTED_MAX_AGE_DAYS = 120;
/** Nor does a velocity estimate older than this. */
export const ESTIMATE_MAX_AGE_DAYS = 28;

export type Current1rm = { kg: number; source: 'tested' | 'velocity'; at: ISODate };

/**
 * The 1RM of a VBT lift to train from on `date`: one actually lifted (squat only) within `TESTED_MAX_AGE_DAYS`,
 * otherwise the latest velocity estimate that passed its checks within `ESTIMATE_MAX_AGE_DAYS`, otherwise none.
 */
export async function current1rm(db: SQLiteDatabase, athleteId: number, lift: string, date: ISODate): Promise<Current1rm | null> {
  const local = (at: string) => toISODate(new Date(at));
  const tested = lift === 'vbt_squat' ? (await listTested1rm(db, athleteId)).at(-1) : undefined;
  if (tested && daysBetween(local(tested.at), date) <= TESTED_MAX_AGE_DAYS) return { kg: tested.kg, source: 'tested', at: local(tested.at) };
  const est = latestOneRm(await listVbtSets(db, athleteId, lift), lift);
  if (est?.oneRm != null && daysBetween(local(est.startedAt), date) <= ESTIMATE_MAX_AGE_DAYS) return { kg: est.oneRm, source: 'velocity', at: local(est.startedAt) };
  return null;
}

/** Load of each session's fastest set, keyed by session. */
export function fastestSetLoads(sets: VbtSet[]): Record<string, number> {
  const fastest: Record<string, VbtSet> = {};
  for (const s of sets) if (!fastest[s.session_id] || s.v > fastest[s.session_id].v) fastest[s.session_id] = s;
  return Object.fromEntries(Object.entries(fastest).map(([id, s]) => [id, s.load]));
}
