import type { AthleteFile, BackupRow } from './backup';
import { firstBlock } from './blocks';
import { addDays, mondayOf, type ISODate } from './dates';
import { diagnose, type DunkInput } from './dunk';
import { APPROACH_TOUCH, BODY_MASS, DROP_JUMP, SQUAT_1RM } from './metrics';
import type { PlanBlock } from './plan';
import { BLOCK_PLAN_CODE } from './templates';
import { touchError, WALL_READ_ERROR_CM } from './touch';

/**
 * The sample athlete a visitor can open without touching their own records: an approach touch of 318 cm,
 * 2 cm short of the 320 cm dunk line (rim 305 + clearance 15), with enough history that the diagnosis is
 * confirmed and a 4-week dunk-blocks plan is already underway.
 * The name is stored in Chinese, like the default athlete, and shown through athleteName.
 */
export const DEMO_NAME = '示例运动员';

/** Stable creation time so a second tap finds the same sample athlete instead of adding another. */
export const DEMO_CREATED_AT = '2026-01-15T08:00:00.000Z';

const MASS_KG = 80;
const STANDING_REACH_CM = 250;

export type DemoAthlete = {
  /** What `diagnose` reads. Latest approach touch is 318 cm. */
  input: DunkInput;
  block: PlanBlock;
  tables: AthleteFile['tables'];
};

type Tables = AthleteFile['tables'];

function noon(date: ISODate): string {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(y, m - 1, d, 12, 0, 0).toISOString();
}

/** Mean of the best three, which is how an approach-touch session is scored. */
function top3Mean(values: number[]): number {
  const best = [...values].sort((a, b) => b - a).slice(0, 3);
  return best.reduce((sum, v) => sum + v, 0) / best.length;
}

/**
 * One realistic profile, dates counted back from `asOf` so the plan is in progress and the tests the diagnosis
 * leans on are inside the stale window wherever the function is called.
 */
export function buildDemoAthlete(asOf: ISODate): DemoAthlete {
  const ago = (days: number) => addDays(asOf, -days);
  const cmj = [
    { date: ago(40), cm: 52 },
    { date: ago(20), cm: 55 },
    { date: ago(4), cm: 58 },
  ];
  const sj = [
    { date: ago(40), cm: 48 },
    { date: ago(20), cm: 51 },
    { date: ago(4), cm: 54 },
  ];
  const squats = [
    { date: ago(28), kg: 140 },
    { date: ago(6), kg: 152 },
  ];
  // Two ladders, both past the strength line and the RSI line, so the limiter is transfer twice.
  const ladders = [
    {
      date: ago(35),
      jumps: [
        { box: 30, rsi: 1.7, contactMs: 220 },
        { box: 45, rsi: 2.05, contactMs: 200 },
        { box: 60, rsi: 1.9, contactMs: 190 },
      ],
    },
    {
      date: ago(5),
      jumps: [
        { box: 30, rsi: 1.85, contactMs: 200 },
        { box: 45, rsi: 2.2, contactMs: 175 },
        { box: 60, rsi: 2.0, contactMs: 180 },
      ],
    },
  ];
  // Six jumps a session; the best three are the session result (318 on the latest day).
  const touches = [
    { date: ago(49), jumps: [302, 302, 302, 298, 296, 294] },
    { date: ago(28), jumps: [310, 310, 310, 306, 304, 302] },
    { date: ago(14), jumps: [314, 314, 314, 310, 308, 306] },
    { date: ago(2), jumps: [318, 318, 318, 314, 312, 310] },
  ];
  const latestTouch = touches.at(-1)!.jumps;
  const spread = touchError([...latestTouch].sort((a, b) => b - a).slice(0, 3), WALL_READ_ERROR_CM);

  const input: DunkInput = {
    bodyMassKg: MASS_KG,
    standingReachCm: STANDING_REACH_CM,
    cmj: cmj.map((r) => r.cm),
    sj: sj.map((r) => r.cm),
    approachTouch: touches.map((t) => top3Mean(t.jumps)),
    squat1rm: squats.map((s) => s.kg),
    squatMassKg: squats.map(() => MASS_KG),
    dropJumps: ladders.map((l) => {
      const best = l.jumps.reduce((a, b) => (b.rsi > a.rsi ? b : a));
      return { rsi: best.rsi, contactMs: best.contactMs };
    }),
    fvPct: [],
    // Wall marks, each also stored with a zero video gap, so the run-up gain can be compared.
    touchOffsetCm: 0,
    approachMethod: 'wall',
    approachSpread: { jumps: spread.n, errorCm: spread.errorCm },
    asOf,
    latestAt: { squat: squats.at(-1)!.date, drop_jump: ladders.at(-1)!.date, approach: touches.at(-1)!.date, cmj: cmj.at(-1)!.date },
  };

  const planStart = addDays(mondayOf(asOf), -7);
  const block = firstBlock(diagnose(input), planStart);
  const tables = rows({ asOf, planStart, block, cmj, sj, squats, ladders, touches });
  return { input, block, tables };
}

function rows(p: {
  asOf: ISODate;
  planStart: ISODate;
  block: PlanBlock;
  cmj: { date: ISODate; cm: number }[];
  sj: { date: ISODate; cm: number }[];
  squats: { date: ISODate; kg: number }[];
  ladders: { date: ISODate; jumps: { box: number; rsi: number; contactMs: number }[] }[];
  touches: { date: ISODate; jumps: number[] }[];
}): Tables {
  const tables: Tables = { athlete: [], test_session: [], trial: [], plan: [], workout: [], set_log: [], dunk_attempt: [] };
  let trialId = 1;
  const session = (metric: string, date: ISODate, id = `${metric}-${date}`) => {
    tables.test_session.push({ id, athlete_id: 1, metric_code: metric, started_at: noon(date) });
    return id;
  };
  const trial = (sessionId: string, value: number, extra: BackupRow = {}) => {
    tables.trial.push({ id: trialId++, session_id: sessionId, value, ...extra });
  };

  tables.athlete.push({
    id: 1,
    name: DEMO_NAME,
    body_mass_kg: MASS_KG,
    standing_reach_cm: STANDING_REACH_CM,
    leg_length_cm: null,
    squat_height_cm: null,
    rim_height_cm: null,
    dunk_clearance_cm: null,
    goal_date: null,
    is_demo: 1,
    created_at: DEMO_CREATED_AT,
  });

  for (const r of p.cmj) trial(session('cmj', r.date), r.cm, { detail: '{"source":"manual"}' });
  for (const r of p.sj) trial(session('sj', r.date), r.cm, { detail: '{"source":"manual"}' });
  for (const r of p.squats) {
    trial(session(SQUAT_1RM.code, r.date), r.kg, { detail: '{"source":"tested"}' });
    // Weigh-in the same day, so the strength ratio uses this mass. The id is retargeted on import.
    const id = `day-1-${BODY_MASS.code}-${r.date}`;
    tables.test_session.push({ id, athlete_id: 1, metric_code: BODY_MASS.code, started_at: noon(r.date) });
    trial(id, MASS_KG, { detail: '{"source":"manual"}' });
  }
  for (const ladder of p.ladders) {
    const id = session(DROP_JUMP.code, ladder.date);
    for (const j of ladder.jumps) {
      trial(id, j.rsi, { detail: JSON.stringify({ source: 'manual', box_cm: j.box, contact_ms: j.contactMs, height_cm: 40 }) });
    }
  }
  for (const t of p.touches) {
    const id = session(APPROACH_TOUCH.code, t.date);
    for (const value of t.jumps) {
      // touched = reach + jump, so the wall-versus-video gap is 0 and the run-up can be compared with the standing jump.
      trial(id, value, { detail: JSON.stringify({ source: 'manual', touched_cm: value, standing_reach_cm: STANDING_REACH_CM, jump_cm: value - STANDING_REACH_CM }) });
    }
  }

  tables.plan.push({
    id: 1,
    athlete_id: 1,
    template_code: BLOCK_PLAN_CODE,
    start_date: p.planStart,
    weekdays: JSON.stringify([1, 3, 5]),
    blocks: JSON.stringify([p.block]),
    deloads: '[]',
    ended_at: null,
  });
  const logged = [
    { id: 1, date: p.planStart, code: 'T1', rpe: 6, minutes: 50 },
    { id: 2, date: addDays(p.planStart, 2), code: 'T2', rpe: 7, minutes: 55 },
  ];
  for (const w of logged) {
    tables.workout.push({
      id: w.id,
      plan_id: 1,
      date: w.date,
      session_code: w.code,
      readiness: 'ready',
      cmj_drop: null,
      adjustments: '[]',
      reason: null,
      started_at: noon(w.date),
      finished_at: noon(w.date),
      session_rpe: w.rpe,
      duration_min: w.minutes,
    });
  }
  const sets: BackupRow[] = [
    { id: 1, workout_id: 1, exercise_code: 'approach_jump', set_no: 1, reps: 3, load_kg: null, rpe: null },
    { id: 2, workout_id: 1, exercise_code: 'sprint_20', set_no: 1, reps: 1, load_kg: null, rpe: null },
    { id: 3, workout_id: 2, exercise_code: 'back_squat', set_no: 1, reps: 3, load_kg: 125, rpe: 8, mean_velocity: 0.42 },
    { id: 4, workout_id: 2, exercise_code: 'depth_jump', set_no: 1, reps: 4, load_kg: null, rpe: null },
  ];
  tables.set_log.push(...sets);

  tables.dunk_attempt.push(
    { id: 1, athlete_id: 1, at: noon(addDays(p.asOf, -9)), rim_cm: 305, ball: 'basketball', outcome: 'short' },
    { id: 2, athlete_id: 1, at: noon(addDays(p.asOf, -3)), rim_cm: 305, ball: 'basketball', outcome: 'rim' },
  );
  return tables;
}
