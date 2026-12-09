import type { PackedTrack } from '@/domain/barPath';

import { exportAthlete, importAthlete } from '../athleteData';
import { exportBackup, restoreBackup } from '../backup';
import { loadDunkInputs } from '../dunk';
import { LATEST_VERSION, migrate } from '../migrations';
import { listTestJumps } from '../pain';
import { addTrial, deleteTrial, ensureSession, getAthlete, latestResults, listTrials, updateAthlete } from '../repo';
import { openMemoryDb } from '../testing/memoryDb';
import { addVbtSet, getVbtTrial, latestEstimate, latestOneRm, listVbtSets, sessionEstimates } from '../vbt';

async function setup() {
  const db = openMemoryDb();
  await migrate(db);
  return db;
}

const SAMPLE_TRACK: PackedTrack = {
  d: 180,
  cm: 45,
  ts: 1,
  fps: 60,
  inc: [1],
  s: [
    [0, 30000, 60000, 950],
    [16667, 30000, 58000, 960],
  ],
};

describe('v17 trial_track split and dual-read compatibility', () => {
  it('stores new VBT tracks in trial_track instead of trial.detail, omits track in listVbtSets, and reads via getVbtTrial', async () => {
    const db = await setup();
    expect(LATEST_VERSION).toBeGreaterThanOrEqual(17);

    const trialId = await addVbtSet(db, 1, 'vbt-1', 'vbt_squat', {
      load: 110,
      v: 0.72,
      reps: 3,
      source: 'video',
      plateCm: 45,
      videoUri: 'file:///docs/vbt-videos/vbt-1.mp4',
      track: SAMPLE_TRACK,
    });

    // trial.detail must NOT hold the large PackedTrack blob anymore.
    const rawTrial = await db.getFirstAsync<{ detail: string | null }>('SELECT detail FROM trial WHERE id = ?', trialId);
    const parsedDetail = JSON.parse(rawTrial!.detail!) as Record<string, unknown>;
    expect(parsedDetail.track).toBeUndefined();
    expect(parsedDetail.has_track).toBe(true);

    // trial_track holds the packed JSON linked to trial_id.
    const trackRow = await db.getFirstAsync<{ trial_id: number; data: string }>('SELECT trial_id, data FROM trial_track WHERE trial_id = ?', trialId);
    expect(trackRow).not.toBeNull();
    expect(JSON.parse(trackRow!.data)).toEqual(SAMPLE_TRACK);

    // listVbtSets stays lightweight (no track payload) while flagging hasTrack.
    const sets = await listVbtSets(db, 1, 'vbt_squat');
    expect(sets).toHaveLength(1);
    expect(sets[0].track).toBeUndefined();
    expect(sets[0].hasTrack).toBe(true);

    // getVbtTrial reads from trial_track.
    const full = await getVbtTrial(db, trialId);
    expect(full).toMatchObject({ id: trialId, plateCm: 45, track: SAMPLE_TRACK });

    // Deleting the trial cascades and removes its trial_track row.
    await deleteTrial(db, trialId);
    expect(await db.getFirstAsync('SELECT 1 FROM trial_track WHERE trial_id = ?', trialId)).toBeNull();
  });

  it('falls back to legacy trial.detail.track when no trial_track row exists', async () => {
    const db = await setup();
    await ensureSession(db, 'legacy-vbt', 1, 'vbt_squat');
    const trialId = await addTrial(db, {
      session_id: 'legacy-vbt',
      value: 0.68,
      load_kg: 100,
      video_uri: 'file:///docs/videos/old.mp4',
      detail: { source: 'video', plate_cm: 45, track: SAMPLE_TRACK },
    });

    const full = await getVbtTrial(db, trialId);
    expect(full).toMatchObject({ id: trialId, plateCm: 45, track: SAMPLE_TRACK });

    const [summary] = await listVbtSets(db, 1, 'vbt_squat');
    expect(summary.track).toBeUndefined();
    expect(summary.hasTrack).toBe(true);
  });

  it('preserves trial_track across exportBackup/restoreBackup and exportAthlete/importAthlete', async () => {
    const db = await setup();
    const trialId = await addVbtSet(db, 1, 'vbt-export', 'vbt_squat', {
      load: 100,
      v: 0.75,
      reps: 3,
      source: 'video',
      plateCm: 45,
      track: SAMPLE_TRACK,
    });

    const backup = await exportBackup(db);
    expect(backup.tables.trial_track).toHaveLength(1);
    const restoredDb = await setup();
    expect(await restoreBackup(restoredDb, backup)).toEqual({ ok: true });
    expect((await getVbtTrial(restoredDb, trialId))?.track).toEqual(SAMPLE_TRACK);

    const athleteFile = await exportAthlete(db, 1);
    expect(athleteFile.tables.trial_track).toHaveLength(1);
    const targetDb = await setup();
    await addVbtSet(targetDb, 1, 'existing-vbt', 'vbt_squat', { load: 60, v: 1.0, reps: 3, source: 'manual' });
    const imported = await importAthlete(targetDb, athleteFile);
    expect(imported.ok).toBe(true);
    if (imported.ok) {
      const importedSets = await listVbtSets(targetDb, imported.athleteId, 'vbt_squat');
      expect(importedSets).toHaveLength(1);
      expect((await getVbtTrial(targetDb, importedSets[0].id))?.track).toEqual(SAMPLE_TRACK);
    }
  });

  it('computes sessionEstimates in O(N) and latestEstimate/latestOneRm with reverse early-stop', () => {
    const sets = [
      { id: 1, session_id: 's1', started_at: '2026-10-01T10:00:00Z', load: 60, v: 1.0, reps: 3, repV: null },
      { id: 2, session_id: 's1', started_at: '2026-10-01T10:00:00Z', load: 80, v: 0.8, reps: 3, repV: null },
      { id: 3, session_id: 's1', started_at: '2026-10-01T10:00:00Z', load: 100, v: 0.6, reps: 3, repV: null },
      { id: 4, session_id: 's2', started_at: '2026-10-05T10:00:00Z', load: 60, v: 1.2, reps: 3, repV: null },
      { id: 5, session_id: 's2', started_at: '2026-10-05T10:00:00Z', load: 80, v: 1.0, reps: 3, repV: null },
      { id: 6, session_id: 's3', started_at: '2026-10-08T10:00:00Z', load: 0, v: 1.5, reps: 3, repV: null },
    ];
    const all = sessionEstimates(sets, 'vbt_squat');
    expect(all.map((e) => e.sessionId)).toEqual(['s1', 's2']);
    expect(latestEstimate(sets, 'vbt_squat')).toEqual(all[1]);
    expect(latestOneRm(sets, 'vbt_squat')).toEqual(all[0]);
  });
});

describe('hot-path SQL consolidation and range queries', () => {
  it('queries approach_touch only once inside loadDunkInputs', async () => {
    const db = await setup();
    const athlete = (await getAthlete(db, 1))!;
    await updateAthlete(db, { ...athlete, body_mass_kg: 76, standing_reach_cm: 240 });
    await ensureSession(db, 't1', 1, 'approach_touch');
    await addTrial(db, { session_id: 't1', value: 310, detail: { source: 'video', jump_cm: 64, standing_reach_cm: 240, touched_cm: 310 } });
    await addTrial(db, { session_id: 't1', value: 312, detail: { source: 'video', jump_cm: 66, standing_reach_cm: 240, touched_cm: 312 } });

    const getAll = jest.spyOn(db, 'getAllAsync');
    const input = await loadDunkInputs(db, (await getAthlete(db, 1))!);
    const touchQueries = getAll.mock.calls.filter((c) => c.some((arg) => arg === 'approach_touch' || (Array.isArray(arg) && arg.includes('approach_touch'))));
    getAll.mockRestore();

    expect(touchQueries).toHaveLength(1);
    expect(input.approachTouch).toEqual([311]);
    expect(input.touchOffsetCm).toBe(6);
    expect(input.approachMethod).toBe('wall');
    expect(input.approachSpread).toEqual({ jumps: 2, errorCm: 2.8 });
  });

  it('filters listTestJumps to a ±1 day UTC window instead of scanning full history', async () => {
    const db = await setup();
    const add = async (id: string, at: Date, n: number) => {
      await ensureSession(db, id, 1, 'cmj');
      await db.runAsync('UPDATE test_session SET started_at = ? WHERE id = ?', at.toISOString(), id);
      for (let i = 0; i < n; i++) await addTrial(db, { session_id: id, value: 40 + i });
    };
    await add('old', new Date(2025, 0, 15, 10), 10);
    await add('prev', new Date(2026, 10, 1, 23, 30), 2);
    await add('day-early', new Date(2026, 10, 2, 0, 15), 2);
    await add('day-late', new Date(2026, 10, 2, 23, 45), 3);
    await add('next', new Date(2026, 10, 3, 0, 15), 4);

    const getAll = jest.spyOn(db, 'getAllAsync');
    const jumps = await listTestJumps(db, 1, '2026-11-02');
    const sqls = getAll.mock.calls.map((c) => String(c[0]));
    getAll.mockRestore();

    expect(jumps).toBe(5);
    expect(sqls.some((s) => /started_at\s*>=\s*\?/.test(s) && /started_at\s*<\s*\?/.test(s))).toBe(true);
  });

  it('uses range predicate + ROW_NUMBER in latestResults and skips empty newer sessions', async () => {
    const db = await setup();
    const add = async (id: string, code: string, at: string, vals: number[]) => {
      await ensureSession(db, id, 1, code);
      await db.runAsync('UPDATE test_session SET started_at = ? WHERE id = ?', at, id);
      for (const v of vals) await addTrial(db, { session_id: id, value: v });
    };
    await add('s1', 'sprint_10', '2026-10-01T10:00:00Z', [1.85, 1.82]);
    await add('s2', 'sprint_10', '2026-10-05T10:00:00Z', [1.79, 1.81]);
    await add('s3-empty', 'sprint_10', '2026-10-10T10:00:00Z', []);
    await add('s4', 'sprint_30', '2026-10-06T10:00:00Z', [4.35, 4.4]);
    await add('other', 'cmj', '2026-10-06T10:00:00Z', [45]);

    const getAll = jest.spyOn(db, 'getAllAsync');
    const latest = await latestResults(db, 1, 'sprint_%');
    const sql = String(getAll.mock.calls[0]?.[0] ?? '');
    getAll.mockRestore();

    expect(sql).toMatch(/ROW_NUMBER\(\)/i);
    expect(sql).not.toMatch(/\bLIKE\b/i);
    expect(Object.keys(latest).sort()).toEqual(['sprint_10', 'sprint_30']);
    expect(latest.sprint_10).toMatchObject({ session_id: 's2', best: 1.79, trials: 2 });
    expect(latest.sprint_30).toMatchObject({ session_id: 's4', best: 4.35, trials: 2 });
  });
});

describe('cold-start repair batching and multi-value INSERT batching', () => {
  it('checks an already-migrated database in a single metadata query instead of 30+ serial PRAGMAs', async () => {
    const db = await setup();
    const getAll = jest.spyOn(db, 'getAllAsync');
    const getFirst = jest.spyOn(db, 'getFirstAsync');
    await migrate(db);
    // Only PRAGMA user_version (getFirst) + 1 batched metadata query (getAll).
    expect(getAll.mock.calls.length).toBeLessThanOrEqual(1);
    expect(getFirst.mock.calls.length).toBeLessThanOrEqual(1);
    getAll.mockRestore();
    getFirst.mockRestore();
  });

  it('uses batched multi-value INSERTs during restoreBackup and importAthlete', async () => {
    const db = await setup();
    await ensureSession(db, 'bulk', 1, 'cmj');
    await db.withTransactionAsync(async () => {
      for (let i = 0; i < 200; i++) {
        await db.runAsync('INSERT INTO trial (session_id, value) VALUES (?, ?)', 'bulk', 40 + (i % 15));
      }
    });
    const backup = await exportBackup(db);
    const athleteFile = await exportAthlete(db, 1);

    // 1. restoreBackup batching
    const target1 = await setup();
    const run1 = jest.spyOn(target1, 'runAsync');
    expect(await restoreBackup(target1, backup)).toEqual({ ok: true });
    const trialInserts1 = run1.mock.calls.filter((c) => String(c[0]).startsWith('INSERT INTO "trial"'));
    run1.mockRestore();
    expect(trialInserts1.length).toBeLessThanOrEqual(10);
    expect(await listTrials(target1, 'bulk')).toHaveLength(200);

    // 2. importAthlete batching
    const target2 = await setup();
    const run2 = jest.spyOn(target2, 'runAsync');
    const imp = await importAthlete(target2, athleteFile);
    const trialInserts2 = run2.mock.calls.filter((c) => String(c[0]).startsWith('INSERT INTO "trial"'));
    run2.mockRestore();
    expect(imp.ok).toBe(true);
    expect(trialInserts2.length).toBeLessThanOrEqual(10);
    expect(await listTrials(target2, 'bulk')).toHaveLength(200);
  });
});
