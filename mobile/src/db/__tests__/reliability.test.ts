import type { SQLiteDatabase } from 'expo-sqlite';

import { analysisHistory } from '../analysis';
import { exportBackup, restoreBackup } from '../backup';
import { addDropJump, listDropJumps } from '../jumps';
import { listCmjMeans } from '../load';
import { LATEST_VERSION, migrate } from '../migrations';
import {
  addTrial,
  clearSavedVideoUris,
  createAthlete,
  deleteTrial,
  ensureSession,
  listSessionResults,
  listTrials,
  listVbtVideoUris,
  sessionTimings,
} from '../repo';
import { saveRecoveryDay } from '../recovery';
import { lastSlamSetup } from '../slam';
import { listTechniqueTakes, TECHNIQUE_CODE } from '../technique';
import { openMemoryDb } from '../testing/memoryDb';
import { latestTouchMethod, recalibrateTouches, touchOffsetFor } from '../touch';
import { applyExerciseSwap, getActivePlan, getWorkout, logSet, startPlan, startWorkout } from '../training';
import { addVbtSet, getVbtTrial, listVbtSets } from '../vbt';
import { isPristine } from '@/domain/backup';
import { getMetric } from '@/domain/metrics';

async function setup() {
  const db = openMemoryDb();
  await migrate(db);
  return db;
}

/**
 * Shared-connection async handle (like expo-sqlite on web OPFS or RN async bridge) where every call yields a timer
 * turn so overlapping transactions on the same connection interleave unless serialized by a write lock.
 */
function sharedAsyncHandle(connection: SQLiteDatabase, path = 'shared-test.db'): SQLiteDatabase {
  const yieldCall =
    <A extends unknown[], R>(call: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      return call(...args);
    };
  const handle = {
    databasePath: path,
    isInTransactionAsync: yieldCall(() => connection.isInTransactionAsync()),
    execAsync: yieldCall((sql: string) => connection.execAsync(sql)),
    runAsync: yieldCall((sql: string, ...args: unknown[]) => connection.runAsync(sql, ...(args as []))),
    getAllAsync: yieldCall((sql: string, ...args: unknown[]) => connection.getAllAsync(sql, ...(args as []))),
    getFirstAsync: yieldCall((sql: string, ...args: unknown[]) => connection.getFirstAsync(sql, ...(args as []))),
    async withTransactionAsync(task: () => Promise<void>) {
      try {
        await handle.execAsync('BEGIN');
        await task();
        await handle.execAsync('COMMIT');
      } catch (e) {
        try {
          await handle.execAsync('ROLLBACK');
        } catch {
          // Match expo-sqlite: keep the original error.
        }
        throw e;
      }
    },
  };
  return handle as unknown as SQLiteDatabase;
}

describe('SQLite PRAGMAs and local sync state isolation', () => {
  it('configures busy_timeout, synchronous=NORMAL, temp_store=MEMORY and 16MB cache on migrate', async () => {
    const db = await setup();
    const busy = await db.getFirstAsync<{ timeout: number }>('PRAGMA busy_timeout');
    const sync = await db.getFirstAsync<{ synchronous: number }>('PRAGMA synchronous');
    const temp = await db.getFirstAsync<{ temp_store: number }>('PRAGMA temp_store');
    const cache = await db.getFirstAsync<{ cache_size: number }>('PRAGMA cache_size');

    expect(busy?.timeout).toBe(5000);
    expect(sync?.synchronous).toBe(1); // NORMAL
    expect(temp?.temp_store).toBe(2); // MEMORY
    expect(cache?.cache_size).toBe(-16000);
  });

  it('keeps _local_sync_state out of exportBackup and does not break isPristine', async () => {
    const db = await setup();
    await db.runAsync('INSERT OR REPLACE INTO _local_sync_state (id, dirty_rev, synced_rev, last_hash) VALUES (1, 3, 3, ?)', 'h1');
    const backup = await exportBackup(db);
    expect(backup.schema_version).toBe(LATEST_VERSION);
    expect(backup.tables).not.toHaveProperty('_local_sync_state');
    expect(isPristine(backup)).toBe(true);
  });
});

describe('cross-platform write lock serialization', () => {
  it('serializes overlapping restoreBackup and concurrent writes on a shared connection without ROLLBACK corruption', async () => {
    const raw = await setup();
    const db = sharedAsyncHandle(raw, 'lock-test.db');

    // Seed a backup with enough rows that restoreBackup yields many times inside its transaction.
    await ensureSession(raw, 'seed-cmj', 1, 'cmj');
    for (let i = 0; i < 25; i++) await addTrial(raw, { session_id: 'seed-cmj', value: 40 + i * 0.1 });
    const planId = await startPlan(raw, 1, { templateCode: 'jump-4-1', startDate: '2026-11-01', weekdays: [1, 3, 5] });
    const workout = await startWorkout(raw, { planId, date: '2026-11-02', sessionCode: 'A', readiness: 'ready', cmjDrop: null, adjustments: [] });
    const snap = await exportBackup(raw);

    const [restored, ...writes] = await Promise.all([
      restoreBackup(db, snap),
      saveRecoveryDay(db, 1, { date: '2026-11-02', hrv: 65, rhr: 50, sleep: 7.5, resp: 14 }),
      addVbtSet(db, 1, 'vbt-concurrent', 'vbt_squat', { load: 100, v: 0.72, reps: 3, source: 'manual' }),
      logSet(db, workout.id, { exercise_code: 'back_squat', set_no: 1, reps: 5, load_kg: 100, rpe: 8 }),
      applyExerciseSwap(db, workout.id, 'back_squat', 'back_squat', 'smith_squat'),
    ]);

    expect(restored).toEqual({ ok: true });
    expect(writes[3]).toEqual({ ok: true });
    expect(await listTrials(raw, 'seed-cmj')).toHaveLength(25);
    expect(await listTrials(raw, 'vbt-concurrent')).toHaveLength(1);
    expect(await raw.isInTransactionAsync()).toBe(false);
  });
});

describe('deleteTrial targeted empty-session cleanup', () => {
  it('deletes the emptied session without removing an unrelated empty session created concurrently', async () => {
    const db = await setup();
    await ensureSession(db, 'target-session', 1, 'cmj');
    const trialId = await addTrial(db, { session_id: 'target-session', value: 45 });
    // Another flow just created its session and has not inserted its first trial yet.
    await ensureSession(db, 'other-empty-session', 1, 'sj');

    await deleteTrial(db, trialId);

    const sessions = (await db.getAllAsync<{ id: string }>('SELECT id FROM test_session ORDER BY id')).map((s) => s.id);
    expect(sessions).toEqual(['other-empty-session']);
  });
});

describe('VBT video URI protection', () => {
  it('keeps VBT video URIs when clearing old saved videos and exposes listVbtVideoUris', async () => {
    const db = await setup();
    await ensureSession(db, 'cmj-s', 1, 'cmj');
    await addTrial(db, { session_id: 'cmj-s', value: 42, video_uri: 'file:///docs/videos/cmj-1.mp4' });
    await addVbtSet(db, 1, 'vbt-s', 'vbt_squat', {
      load: 100,
      v: 0.75,
      reps: 3,
      source: 'video',
      videoUri: 'file:///docs/videos/vbt-1.mp4',
    });
    await addVbtSet(db, 1, 'vbt-c', 'vbt_clean_hang', {
      load: 70,
      v: 1.1,
      reps: 2,
      source: 'video',
      videoUri: 'file:///docs/vbt-videos/vbt-2.mp4',
    });

    expect((await listVbtVideoUris(db)).sort()).toEqual([
      'file:///docs/vbt-videos/vbt-2.mp4',
      'file:///docs/videos/vbt-1.mp4',
    ]);

    expect(await clearSavedVideoUris(db)).toBe(1);
    expect((await listTrials(db, 'cmj-s'))[0].video_uri).toBeNull();
    expect((await listTrials(db, 'vbt-s'))[0].video_uri).toBe('file:///docs/videos/vbt-1.mp4');
    expect((await listTrials(db, 'vbt-c'))[0].video_uri).toBe('file:///docs/vbt-videos/vbt-2.mp4');
  });
});

describe('CTE pushdown and covering index for top3 and CMJ means', () => {
  it('avoids full trial table scan and preserves exact ordering and values across multiple athletes', async () => {
    const db = await setup();
    const mate = await createAthlete(db, '队友');
    await ensureSession(db, 's-1', 1, 'approach_touch');
    await db.runAsync("UPDATE test_session SET started_at = '2026-10-01T10:00:00Z' WHERE id = 's-1'");
    for (const v of [310, 318, 316, 317, 312]) await addTrial(db, { session_id: 's-1', value: v });

    await ensureSession(db, 's-2', mate, 'approach_touch');
    for (const v of [290, 295, 300, 305]) await addTrial(db, { session_id: 's-2', value: v });

    await ensureSession(db, 'cmj-1', 1, 'cmj');
    await db.runAsync("UPDATE test_session SET started_at = '2026-10-02T10:00:00Z' WHERE id = 'cmj-1'");
    for (const v of [40, 44, 42, 30]) await addTrial(db, { session_id: 'cmj-1', value: v });

    const top3 = await listSessionResults(db, 1, 'approach_touch', false, 'top3');
    expect(top3).toEqual([{ session_id: 's-1', metric_code: 'approach_touch', started_at: '2026-10-01T10:00:00Z', best: 317, trials: 5 }]);

    const cmj = await listCmjMeans(db, 1);
    expect(cmj).toEqual([{ session_id: 'cmj-1', started_at: '2026-10-02T10:00:00Z', best: 42 }]);

    // Verify the covering index exists and is used instead of a full SCAN trial.
    const top3Plan = await db.getAllAsync<{ detail: string }>(
      `EXPLAIN QUERY PLAN
       WITH filtered AS (SELECT id, metric_code, started_at FROM test_session WHERE athlete_id = ? AND metric_code = ?),
            ranked AS (SELECT f.id AS session_id, f.metric_code, f.started_at, t.id AS trial_id, t.value, ROW_NUMBER() OVER (PARTITION BY t.session_id ORDER BY t.value DESC) AS rank FROM filtered f JOIN trial t ON t.session_id = f.id)
       SELECT session_id, metric_code, started_at, AVG(CASE WHEN rank <= 3 THEN value END) AS best, COUNT(trial_id) AS trials FROM ranked GROUP BY session_id ORDER BY started_at`,
      1,
      'approach_touch',
    );
    const planText = top3Plan.map((r) => r.detail).join('\n');
    expect(planText).not.toMatch(/\bSCAN trial\b/);
    expect(planText).toContain('trial_session_value');
  });
});

describe('safe JSON parsing across all db readers', () => {
  it('warns and degrades safely instead of crashing when JSON cells are malformed or "null"', async () => {
    const db = await setup();
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      // 1. Corrupt plan & workout JSON columns
      const planId = await startPlan(db, 1, { templateCode: 'jump-4-1', startDate: '2026-11-01', weekdays: [1, 3, 5] });
      const w = await startWorkout(db, { planId, date: '2026-11-02', sessionCode: 'A', readiness: 'ready', cmjDrop: null, adjustments: [] });
      await db.runAsync("UPDATE plan SET weekdays = '{bad', deloads = 'null', blocks = '123' WHERE id = ?", planId);
      await db.runAsync("UPDATE workout SET adjustments = '{bad', swaps = 'null' WHERE id = ?", w.id);

      const plan = await getActivePlan(db, 1);
      expect(plan).toMatchObject({ weekdays: [], deloads: [], blocks: [] });
      const workout = await getWorkout(db, planId, '2026-11-02');
      expect(workout).toMatchObject({ adjustments: [], swaps: {} });

      // 2. Corrupt trial.detail across repo, vbt, jumps, touch, analysis, slam, technique
      await ensureSession(db, 's-sprint', 1, 'sprint_10');
      await db.runAsync("INSERT INTO trial (session_id, value, detail) VALUES ('s-sprint', 1.8, '{bad')");
      expect((await listTrials(db, 's-sprint'))[0].detail).toEqual({});
      expect(await sessionTimings(db, 1, 'sprint_10')).toEqual({ 's-sprint': 'video' });

      await ensureSession(db, 's-vbt', 1, 'vbt_squat');
      const vbtRes = await db.runAsync("INSERT INTO trial (session_id, value, load_kg, detail) VALUES ('s-vbt', 0.8, 100, 'null')");
      expect(await listVbtSets(db, 1, 'vbt_squat')).toHaveLength(1);
      expect(await getVbtTrial(db, vbtRes.lastInsertRowId)).toMatchObject({ load: 100, plateCm: null, track: null });

      await addDropJump(db, 1, 's-dj', { boxCm: 30, rsi: 1.9, contactMs: 180, heightCm: 35, flightS: 0.53 });
      await db.runAsync("UPDATE trial SET detail = 'null' WHERE session_id = 's-dj'");
      expect(await listDropJumps(db, 1)).toEqual([expect.objectContaining({ boxCm: 0, contactMs: 0, heightCm: 0 })]);
      expect(await analysisHistory(db, 1, getMetric('dj_rsi')!, 'new-dj', { boxCm: 30 })).toEqual({ previous: [], te: null });

      await ensureSession(db, 's-touch', 1, 'approach_touch');
      await db.runAsync("INSERT INTO trial (session_id, value, detail) VALUES ('s-touch', 300, '{bad')");
      expect(await touchOffsetFor(db, 1)).toBeNull();
      expect(await latestTouchMethod(db, 1)).toBe('wall');
      expect(await recalibrateTouches(db, 1)).toBeNull();

      await ensureSession(db, 's-slam', 1, 'med_ball_slam');
      await db.runAsync("INSERT INTO trial (session_id, value, load_kg, detail) VALUES ('s-slam', 9.2, 6, 'null')");
      expect(await lastSlamSetup(db, 1)).toEqual({ statureCm: null, ballCm: null, ballKg: 6 });

      await ensureSession(db, 's-tech', 1, TECHNIQUE_CODE);
      await db.runAsync("INSERT INTO trial (session_id, value, fps, detail) VALUES ('s-tech', 3.1, 240, 'null')");
      expect(await listTechniqueTakes(db, 1)).toEqual([expect.objectContaining({ sessionId: 's-tech', metrics: {}, flags: [] })]);

      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});
