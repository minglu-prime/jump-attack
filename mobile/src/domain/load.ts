import { compareISODate, dateToDayNum, type ISODate } from './dates';
import { isJump, type Prescription } from './plan';

import { tr } from '@/i18n';

/**
 * Training load the way trackload (github.com/minglu-prime/trackload) tracks it: a daily load, an acute and a
 * chronic exponentially weighted average, and their ratio (ACWR). Two loads use it: session RPE × minutes for
 * training as a whole, and jump count for the knees.
 *
 * The ratio is read as "this week against what you are used to", nothing more: its link to injury is disputed
 * (Impellizzeri 2020), so the app never calls it an injury risk.
 */

export type DailyLoad = { date: ISODate; load: number };

/** λ = 2 ÷ (N + 1): 7 days acute, 28 days chronic. */
export const ACUTE_LAMBDA = 2 / (7 + 1);
export const CHRONIC_LAMBDA = 2 / (28 + 1);

/** The chronic average needs this many days before it is reliable (trackload's own note). */
export const MIN_LOAD_DAYS = 28;

/** Above this the week counts as a fatigue signal (domain/target.ts). */
export const ACWR_HIGH = 1.5;

/** Within ±10% of usual reads as no change. */
const SAME_PCT = 10;
/** Cap on calendar span (≈137 years) to prevent RangeError/OOM on corrupt historical dates. */
const MAX_LOAD_SPAN_DAYS = 50_000;

/** EWMA_today = load × λ + EWMA_yesterday × (1 − λ); the first day starts at its own load. */
export function ewma(loads: number[], lambda: number): number[] {
  const out = new Array<number>(loads.length);
  const keep = 1 - lambda;
  for (let i = 0; i < loads.length; i++) out[i] = i === 0 ? loads[0] : loads[i] * lambda + out[i - 1] * keep;
  return out;
}

/** One load per day from the first recorded day through `asOf`, zero on days without training. */
function daily(loads: DailyLoad[], asOf: ISODate): number[] {
  const asOfDay = dateToDayNum(asOf);
  if (!Number.isFinite(asOfDay)) return [];
  let firstDay = Infinity;
  for (let i = 0; i < loads.length; i++) {
    const l = loads[i];
    if (!Number.isFinite(l.load)) continue;
    const d = dateToDayNum(l.date);
    if (Number.isFinite(d) && d < firstDay) firstDay = d;
  }
  if (!Number.isFinite(firstDay) || asOfDay < firstDay) return [];
  const span = asOfDay - firstDay + 1;
  if (span > MAX_LOAD_SPAN_DAYS) return [];
  const series = new Array<number>(span).fill(0);
  for (let i = 0; i < loads.length; i++) {
    const l = loads[i];
    if (!Number.isFinite(l.load)) continue;
    const d = dateToDayNum(l.date);
    if (Number.isFinite(d) && d >= firstDay && d <= asOfDay) series[d - firstDay] += l.load;
  }
  return series;
}

/** Single-pass scalar EWMA endpoints for acute ÷ chronic, avoiding intermediate EWMA array allocations. */
function acwrFromSeries(series: number[]): number | null {
  const n = series.length;
  if (n < MIN_LOAD_DAYS) return null;
  let acute = series[0];
  let chronic = series[0];
  const keepA = 1 - ACUTE_LAMBDA;
  const keepC = 1 - CHRONIC_LAMBDA;
  for (let i = 1; i < n; i++) {
    const x = series[i];
    acute = x * ACUTE_LAMBDA + acute * keepA;
    chronic = x * CHRONIC_LAMBDA + chronic * keepC;
  }
  return chronic > 0 ? acute / chronic : null;
}

/** Acute ÷ chronic load on `asOf`; null before {@link MIN_LOAD_DAYS} days of records or with no chronic load. */
export function acwrOn(loads: DailyLoad[], asOf: ISODate): number | null {
  return acwrFromSeries(daily(loads, asOf));
}

export type LoadIndex = {
  /** Whether ACWR on `dayNum` exceeds {@link ACWR_HIGH} (O(1) lookup from a single O(T) forward pass). */
  isHighOnDay: (dayNum: number) => boolean;
};

/** Pre-computes daily ACWR high flags in one O(T) forward EWMA pass up through `maxAsOfDay`. */
export function createLoadIndex(loads: DailyLoad[], maxAsOfDay: number): LoadIndex {
  const none: LoadIndex = { isHighOnDay: () => false };
  if (!Number.isFinite(maxAsOfDay) || loads.length === 0) return none;
  let firstDay = Infinity;
  for (let i = 0; i < loads.length; i++) {
    const l = loads[i];
    if (!Number.isFinite(l.load)) continue;
    const d = dateToDayNum(l.date);
    if (Number.isFinite(d) && d < firstDay) firstDay = d;
  }
  if (!Number.isFinite(firstDay) || maxAsOfDay < firstDay) return none;
  const span = maxAsOfDay - firstDay + 1;
  if (span < MIN_LOAD_DAYS || span > MAX_LOAD_SPAN_DAYS) return none;
  const series = new Float64Array(span);
  for (let i = 0; i < loads.length; i++) {
    const l = loads[i];
    if (!Number.isFinite(l.load)) continue;
    const d = dateToDayNum(l.date);
    if (Number.isFinite(d) && d >= firstDay && d <= maxAsOfDay) series[d - firstDay] += l.load;
  }
  const high = new Uint8Array(span);
  let acute = series[0];
  let chronic = series[0];
  const keepA = 1 - ACUTE_LAMBDA;
  const keepC = 1 - CHRONIC_LAMBDA;
  for (let i = 1; i < span; i++) {
    const x = series[i];
    acute = x * ACUTE_LAMBDA + acute * keepA;
    chronic = x * CHRONIC_LAMBDA + chronic * keepC;
    if (i + 1 >= MIN_LOAD_DAYS && chronic > 0 && acute / chronic > ACWR_HIGH) high[i] = 1;
  }
  return {
    isHighOnDay(dayNum: number): boolean {
      const idx = dayNum - firstDay;
      return idx >= 0 && idx < span && high[idx] === 1;
    },
  };
}

/** Session RPE (0–10) × minutes, in arbitrary units. */
export function sessionLoad(minutes: number | null, rpe: number | null): number | null {
  return minutes != null && rpe != null ? minutes * rpe : null;
}

/** Longer than this between start and finish means the workout was closed later, not trained that long. */
const MAX_MINUTES = 240;

/** Whole minutes from start to finish, or null when unfinished or not believable. */
export function workoutMinutes(startedAt: string, finishedAt: string | null): number | null {
  if (!finishedAt) return null;
  const m = Math.round((Date.parse(finishedAt) - Date.parse(startedAt)) / 60000);
  return m >= 1 && m <= MAX_MINUTES ? m : null;
}

const change = (pct: number) => (Math.abs(pct) < SAME_PCT ? tr('差不多') : `${pct > 0 ? tr('高') : tr('低')} ${Math.abs(pct)}%`);

/**
 * One line on a load: against what the athlete is used to once there are 28 days, else the last 7 days against the
 * 7 before. Null with nothing recorded.
 */
export function loadNote(name: string, loads: DailyLoad[], asOf: ISODate): { text: string; high: boolean } | null {
  const series = daily(loads, asOf);
  if (series.length === 0) return null;
  const ratio = acwrFromSeries(series);
  if (ratio != null) {
    const pct = Math.round((ratio - 1) * 100);
    return { text: tr('{name}：这周{p}', { name, p: Math.abs(pct) < SAME_PCT ? tr('和你习惯的差不多') : tr('比你习惯的{pct}', { pct: change(pct) }) }), high: ratio > ACWR_HIGH };
  }
  const sum = (from: number, to: number) => {
    let s = 0;
    const start = Math.max(0, series.length - to);
    const end = series.length - from;
    for (let i = start; i < end; i++) s += series[i];
    return s;
  };
  const week = sum(0, 7);
  const before = sum(7, 14);
  if (before === 0 || series.length < 14) return { text: tr('{name}：记满 {MIN_LOAD_DAYS} 天后，再和你习惯的负荷比', { name, MIN_LOAD_DAYS }), high: false };
  return { text: tr('{name}：最近 7 天比之前 7 天{week}', { name, week: change(Math.round((week / before - 1) * 100)) }), high: false };
}

/** A logged set with the exercise it was prescribed as (undefined when no template has that code any more). */
export type JumpSet = { date: ISODate; reps: number; exercise: Prescription | undefined };

/** Ground contacts per day, the knees' load: ticked jump sets (single-leg ones twice) plus jump-test attempts. */
export function jumpLoads(sets: JumpSet[], tests: { date: ISODate; jumps: number }[]): DailyLoad[] {
  const byDay = new Map<ISODate, number>();
  const add = (date: ISODate, n: number) => byDay.set(date, (byDay.get(date) ?? 0) + n);
  for (const s of sets) if (s.exercise && isJump(s.exercise)) add(s.date, s.exercise.perSide ? s.reps * 2 : s.reps);
  for (const t of tests) add(t.date, t.jumps);
  return [...byDay].sort((a, b) => compareISODate(a[0], b[0])).map(([date, load]) => ({ date, load }));
}
