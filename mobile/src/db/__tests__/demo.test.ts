import { backupHash, isPristine } from '@/domain/backup';
import { CURRENT_ATHLETE_KEY } from '@/state/athlete';
import { DEMO_RETURN_KEY, enterDemoMode, exitDemoMode, type Kv } from '@/state/demoMode';

import { exportBackup } from '../backup';
import { deleteDemoAthlete, ensureDemoAthlete } from '../demo';
import { loadDiagnosis } from '../dunk';
import { migrate } from '../migrations';
import { createAthlete, getAthlete, listAthletes, updateAthlete } from '../repo';
import { openMemoryDb } from '../testing/memoryDb';
import { getActivePlan, listSets, listWorkouts } from '../training';

function memoryKv(): Kv & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: async (k) => map.get(k) ?? null,
    setItem: async (k, v) => void map.set(k, v),
    removeItem: async (k) => void map.delete(k),
  };
}

async function setup() {
  const db = openMemoryDb();
  await migrate(db);
  return db;
}

describe('sample athlete', () => {
  it('does not delete the empty default athlete, or one that already has a profile', async () => {
    const fresh = await setup();
    const kv = memoryKv();
    const demoId = await enterDemoMode(fresh, kv);
    const names = (await listAthletes(fresh)).map((a) => [a.id, a.name, a.is_demo]);
    expect(names).toEqual([
      [1, '我自己', 0],
      [demoId, '示例运动员', 1],
    ]);
    expect(await getAthlete(fresh, 1)).toMatchObject({ body_mass_kg: null, standing_reach_cm: null, is_demo: 0 });
    expect(await ensureDemoAthlete(fresh)).toBe(demoId);

    const used = await setup();
    await updateAthlete(used, { ...(await getAthlete(used, 1))!, name: '我自己', body_mass_kg: 78, standing_reach_cm: 240 });
    await enterDemoMode(used, memoryKv());
    expect(await getAthlete(used, 1)).toMatchObject({ name: '我自己', body_mass_kg: 78, standing_reach_cm: 240, is_demo: 0 });
  });

  it('diagnoses the 318 cm touch against the 320 cm line, with a live dunk-blocks plan', async () => {
    const db = await setup();
    const id = await ensureDemoAthlete(db);
    const athlete = await getAthlete(db, id);
    const diagnosis = await loadDiagnosis(db, athlete!);
    expect(diagnosis.line).toBe(320);
    expect(diagnosis.gapCm).toBe(2);
    expect(diagnosis.missing).toEqual([]);
    expect(diagnosis.confirmed).toBe(true);
    expect(diagnosis.limiter).not.toBeNull();

    const plan = await getActivePlan(db, id);
    expect(plan).toMatchObject({ templateCode: 'dunk-blocks' });
    expect(plan!.blocks?.[0]).toMatchObject({ type: diagnosis.limiter });
    expect(plan!.blocks?.[0].reason).toEqual(expect.any(String));
    expect(plan!.blocks![0].reason!.length).toBeGreaterThan(0);
    const workouts = await listWorkouts(db, plan!.id);
    expect(workouts.filter((w) => w.finishedAt).length).toBeGreaterThanOrEqual(2);
    expect((await listSets(db, workouts[0].id)).length).toBeGreaterThan(0);
  });

  it('leaves demo rows out of the backup, so the hash and a fresh install stay unchanged', async () => {
    const db = await setup();
    const before = await exportBackup(db);
    expect(isPristine(before)).toBe(true);
    await ensureDemoAthlete(db);
    const after = await exportBackup(db);
    expect(after.tables).toEqual(before.tables);
    expect(backupHash(after)).toBe(backupHash(before));
    expect(isPristine(after)).toBe(true);
    expect((await listAthletes(db)).map((a) => a.name)).toContain('示例运动员');

    await db.execAsync('CREATE TABLE future_thing (id INTEGER PRIMARY KEY, athlete_id INTEGER REFERENCES athlete(id))');
    const demo = (await listAthletes(db)).find((a) => a.is_demo === 1)!;
    await db.runAsync('INSERT INTO future_thing (id, athlete_id) VALUES (1, 1), (2, ?)', demo.id);
    expect((await exportBackup(db)).tables.future_thing).toEqual([{ id: 1, athlete_id: 1 }]);
  });

  it('comes back to the real athlete who was selected, and can delete the sample', async () => {
    const db = await setup();
    const mate = await createAthlete(db, '队友');
    const kv = memoryKv();
    await kv.setItem(CURRENT_ATHLETE_KEY, String(mate));
    const demoId = await enterDemoMode(db, kv);
    expect(await kv.getItem(CURRENT_ATHLETE_KEY)).toBe(String(demoId));
    expect(await kv.getItem(DEMO_RETURN_KEY)).toBe(String(mate));

    expect(await exitDemoMode(db, kv)).toBe(mate);
    expect(await kv.getItem(CURRENT_ATHLETE_KEY)).toBe(String(mate));
    expect(await kv.getItem(DEMO_RETURN_KEY)).toBeNull();
    expect(await listAthletes(db)).toHaveLength(3);

    await enterDemoMode(db, kv);
    expect(await exitDemoMode(db, kv, { clear: true })).toBe(mate);
    expect((await listAthletes(db)).map((a) => a.name)).toEqual(['我自己', '队友']);
    expect(await deleteDemoAthlete(db)).toBeUndefined();
  });
});
