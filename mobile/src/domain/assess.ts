import { dateToDayNum, toISODate, type ISODate } from './dates';

export function mean(xs: number[]): number {
  if (xs.length === 0) throw new Error('mean of empty list');
  return xs.reduce((s, x) => s + x, 0) / xs.length;
}

/** Sample standard deviation (n − 1). Returns 0 for fewer than two values. */
export function sd(xs: number[]): number {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((s, x) => s + (x - m) ** 2, 0) / (xs.length - 1));
}

/** Smallest worthwhile change: 0.2 × between-session SD. */
export function smallestWorthwhileChange(history: number[]): number {
  return 0.2 * sd(history);
}

export type ChangeVerdict = 'better' | 'worse' | 'trivial' | 'unknown';

/**
 * Compares a new value with the athlete's own baseline (mean of earlier results).
 * A change only counts when it exceeds the smallest worthwhile change, so test noise isn't read as progress.
 * Needs at least three earlier results to have a meaningful SD.
 */
export function judgeChange(history: number[], latest: number, lowerIsBetter = false): { verdict: ChangeVerdict; delta: number; swc: number } {
  if (history.length < 3) return { verdict: 'unknown', delta: history.length ? latest - mean(history) : 0, swc: 0 };
  const baseline = mean(history);
  const delta = latest - baseline;
  const swc = smallestWorthwhileChange(history);
  if (Math.abs(delta) <= swc) return { verdict: 'trivial', delta, swc };
  const improved = lowerIsBetter ? delta < 0 : delta > 0;
  return { verdict: improved ? 'better' : 'worse', delta, swc };
}

/** CMJ drop vs. baseline that we treat as a neuromuscular fatigue signal. */
export const FATIGUE_DROP = 0.05;

export type Readiness = 'ready' | 'fatigued' | 'unknown';

/**
 * Readiness from today's CMJ against the rolling baseline of the previous `window` sessions.
 * A drop larger than {@link FATIGUE_DROP} flags fatigue.
 */
export function cmjReadiness(previous: number[], today: number, window = 7): { readiness: Readiness; dropPct: number } {
  const recent = previous.slice(-window);
  if (recent.length < 3) return { readiness: 'unknown', dropPct: 0 };
  const baseline = mean(recent);
  const dropPct = (baseline - today) / baseline;
  return { readiness: dropPct > FATIGUE_DROP ? 'fatigued' : 'ready', dropPct };
}

/** A CMJ test session's result, and whether it was typed in or marked on video (undefined: not known, read as one kind). */
export type CmjSessionResult = { started_at: string; best: number; source?: 'manual' | 'video' };

/**
 * Readiness on `date` from CMJ session results: the day's best against the sessions on earlier days.
 * `today` is null when CMJ hasn't been tested that day.
 */
export function readinessOn(results: CmjSessionResult[], date: ISODate): { today: number | null; readiness: Readiness; dropPct: number } {
  const days = results.map((r) => toISODate(new Date(r.started_at)));
  let best: CmjSessionResult | null = null;
  for (let i = 0; i < results.length; i++) {
    if (days[i] === date && (!best || results[i].best > best.best)) best = results[i];
  }
  if (!best) return { today: null, readiness: 'unknown', dropPct: 0 };
  // A typed-in result (a jump mat, My Jump) and one marked on video differ by more than the 5% fatigue line, so each
  // is read against its own kind only: one mis-marked video would otherwise drag the baseline down and hide fatigue.
  const before: number[] = [];
  for (let i = 0; i < results.length; i++) {
    if (days[i] < date && results[i].source === best.source) before.push(results[i].best);
  }
  return { today: best.best, ...cmjReadiness(before, best.best) };
}

export type CmjIndex = {
  /** Mathematically identical to `readinessOn(results, date).readiness` with dates parsed once. */
  readinessOnDay: (dayNum: number) => Readiness;
};

type SourceBucket = { days: Int32Array; bests: Float64Array; sorted: boolean };

/** Pre-parses CMJ session timestamps once for O(log C) per-day batch lookups (`target.ts poorDays`). */
export function createCmjIndex(results: CmjSessionResult[], window = 7): CmjIndex {
  const bestByDay = new Map<number, CmjSessionResult>();
  const rawBySource = new Map<CmjSessionResult['source'], { days: number[]; bests: number[]; sorted: boolean }>();
  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    const day = dateToDayNum(toISODate(new Date(r.started_at)));
    if (!Number.isFinite(day)) continue;
    const prev = bestByDay.get(day);
    if (!prev || r.best > prev.best) bestByDay.set(day, r);
    let bucket = rawBySource.get(r.source);
    if (!bucket) {
      bucket = { days: [], bests: [], sorted: true };
      rawBySource.set(r.source, bucket);
    }
    if (bucket.days.length > 0 && day < bucket.days[bucket.days.length - 1]) bucket.sorted = false;
    bucket.days.push(day);
    bucket.bests.push(r.best);
  }
  const bySource = new Map<CmjSessionResult['source'], SourceBucket>();
  for (const [src, b] of rawBySource) {
    bySource.set(src, { days: Int32Array.from(b.days), bests: Float64Array.from(b.bests), sorted: b.sorted });
  }
  return {
    readinessOnDay(dayNum: number): Readiness {
      const best = bestByDay.get(dayNum);
      if (!best) return 'unknown';
      const bucket = bySource.get(best.source);
      if (!bucket) return 'unknown';
      const { days, bests, sorted } = bucket;
      let sum = 0;
      let cnt = 0;
      if (sorted) {
        let lo = 0;
        let hi = days.length;
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (days[mid] < dayNum) lo = mid + 1;
          else hi = mid;
        }
        const start = Math.max(0, lo - window);
        cnt = lo - start;
        if (cnt < 3) return 'unknown';
        for (let i = start; i < lo; i++) sum += bests[i];
      } else {
        for (let i = days.length - 1; i >= 0 && cnt < window; i--) {
          if (days[i] < dayNum) {
            sum += bests[i];
            cnt++;
          }
        }
        if (cnt < 3) return 'unknown';
      }
      const baseline = sum / cnt;
      const dropPct = (baseline - best.best) / baseline;
      return dropPct > FATIGUE_DROP ? 'fatigued' : 'ready';
    },
  };
}

/** Whether a result was recorded on one of the `poor` days (days the athlete was in poor shape). */
export function onPoorDay(r: { started_at: string }, poor?: ReadonlySet<ISODate>): boolean {
  return poor?.has(toISODate(new Date(r.started_at))) ?? false;
}

/**
 * What session `sessionId` is judged against: the bests of the sessions before it, leaving out those from
 * `poor` days so one bad day doesn't drag the trend down, and whether the session itself fell on a poor day
 * (it then doesn't count toward the trend either). `results` are in recording order.
 */
export function trendBaseline<T extends { session_id: string; started_at: string; best: number }>(
  results: T[],
  sessionId: string,
  poor?: ReadonlySet<ISODate>,
): { previous: number[]; poorDay: boolean } {
  const i = results.findIndex((r) => r.session_id === sessionId);
  const earlier = i < 0 ? results : results.slice(0, i);
  return { previous: earlier.filter((r) => !onPoorDay(r, poor)).map((r) => r.best), poorDay: i >= 0 && onPoorDay(results[i], poor) };
}
