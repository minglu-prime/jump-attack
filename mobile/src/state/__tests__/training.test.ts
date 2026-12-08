import { migrate } from '@/db/migrations';
import { setPain } from '@/db/pain';
import { openMemoryDb } from '@/db/testing/memoryDb';
import { startPlan, startWorkout } from '@/db/training';
import { addTested1rm, addVbtSet } from '@/db/vbt';
import { planDay } from '@/domain/plan';
import { createTrainingReadCache, loadDay, loadPersonalNumbers, loadSuggestions, loadTraining } from '@/state/training';

it('deduplicates vbt_squat, knee_pain, and squat_1rm queries across a workout load', async () => {
  const db = openMemoryDb();
  await migrate(db);
  const date = '2026-10-19';
  await startPlan(db, 1, { templateCode: 'jump-4-1', startDate: date, weekdays: [1, 3, 5] });
  await addTested1rm(db, 1, 'rm-1', 140);
  await addVbtSet(db, 1, 'vbt-1', 'vbt_squat', { load: 60, v: 1.0, reps: 3, source: 'manual' });
  await addVbtSet(db, 1, 'vbt-1', 'vbt_squat', { load: 80, v: 0.8, reps: 3, source: 'manual' });
  await addVbtSet(db, 1, 'vbt-1', 'vbt_squat', { load: 100, v: 0.6, reps: 2, source: 'manual' });
  await setPain(db, 1, { date, kind: 'morning', score: 2 });

  const data = (await loadTraining(db, 1))!;
  const planned = planDay(data.template, data.plan, date)!;
  const workout = await startWorkout(db, {
    planId: data.plan.id,
    date,
    sessionCode: planned.session.code,
    readiness: 'ready',
    cmjDrop: null,
    adjustments: [],
  });

  const queries: { sql: string; params: unknown[] }[] = [];
  const origGetAll = db.getAllAsync.bind(db);
  db.getAllAsync = (async (...args: Parameters<typeof origGetAll>) => {
    const [sql, ...params] = args;
    queries.push({ sql, params });
    return origGetAll(...args);
  }) as typeof db.getAllAsync;

  const shared = createTrainingReadCache(db, 1);
  const [pain, day, personal] = await Promise.all([
    shared.pain(),
    loadDay(db, data.plan, date, workout, shared),
    loadPersonalNumbers(db, 1, date, shared),
  ]);
  const suggested = await loadSuggestions(db, 1, planned.session.items, date, day, shared);
  const warmupSets = await shared.vbtSets('vbt_squat');

  expect(pain).toHaveLength(1);
  expect(personal.squat1rmKg).toBe(140);
  expect(suggested.back_squat?.oneRm).toBe(140);
  expect(warmupSets).toHaveLength(3);

  const countByParam = (needle: string) => queries.filter((q) => q.params.includes(needle) || q.sql.includes(needle)).length;
  expect(countByParam('vbt_squat')).toBe(1);
  expect(countByParam('knee_pain')).toBe(1);
  expect(countByParam('squat_1rm')).toBe(1);
});

it('queries vbt_squat only once inside standalone loadSuggestions', async () => {
  const db = openMemoryDb();
  await migrate(db);
  const date = '2026-10-19';
  await startPlan(db, 1, { templateCode: 'jump-4-1', startDate: date, weekdays: [1, 3, 5] });
  await addVbtSet(db, 1, 'vbt-1', 'vbt_squat', { load: 60, v: 1.0, reps: 3, source: 'manual' });
  await addVbtSet(db, 1, 'vbt-1', 'vbt_squat', { load: 80, v: 0.8, reps: 3, source: 'manual' });
  await addVbtSet(db, 1, 'vbt-1', 'vbt_squat', { load: 100, v: 0.6, reps: 2, source: 'manual' });

  const data = (await loadTraining(db, 1))!;
  const planned = planDay(data.template, data.plan, date)!;

  let vbtSquatQueries = 0;
  const origGetAll = db.getAllAsync.bind(db);
  db.getAllAsync = (async (...args: Parameters<typeof origGetAll>) => {
    const [, ...params] = args;
    if (params.includes('vbt_squat')) vbtSquatQueries += 1;
    return origGetAll(...args);
  }) as typeof db.getAllAsync;

  const suggested = await loadSuggestions(db, 1, planned.session.items, date);
  expect(suggested.back_squat?.oneRm).toBeCloseTo(130, 0);
  expect(vbtSquatQueries).toBe(1);
});
