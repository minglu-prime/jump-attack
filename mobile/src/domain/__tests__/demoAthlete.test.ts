import { diagnose } from '../dunk';
import { buildDemoAthlete } from '../demoAthlete';

// Rim 305 cm + the default 15 cm clearance is the 320 cm dunk line (domain/dunk.ts). 320 − 318 = 2.
describe('buildDemoAthlete', () => {
  const built = buildDemoAthlete('2026-12-01');
  const diagnosis = diagnose(built.input);

  it('is 2 cm short of the 320 cm line, with a confirmed limiter and nothing left to measure', () => {
    expect(built.input.approachTouch.at(-1)).toBe(318);
    expect(diagnosis.line).toBe(320);
    expect(diagnosis.gapCm).toBe(2);
    expect(diagnosis.missing).toEqual([]);
    expect(diagnosis.limiter).not.toBeNull();
    expect(diagnosis.confirmed).toBe(true);
  });

  it('starts a dunk-blocks plan on that limiter, and says why', () => {
    expect(built.block.type).toBe(diagnosis.limiter);
    expect(built.block.reason).toEqual(expect.any(String));
    expect(built.block.reason!.length).toBeGreaterThan(0);
    expect(built.tables.plan[0]).toMatchObject({ template_code: 'dunk-blocks', ended_at: null });
    expect(built.tables.workout.length).toBeGreaterThanOrEqual(2);
    expect(built.tables.athlete[0]).toMatchObject({ name: '示例运动员', is_demo: 1 });
  });

  it('builds the same athlete every time for the same day', () => {
    expect(buildDemoAthlete('2026-12-01')).toEqual(built);
  });
});
