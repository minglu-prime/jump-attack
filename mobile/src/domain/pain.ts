import { addDays, compareISODate, dateToDayNum, type ISODate } from './dates';
import { isJump, type Adjustment, type Prescription, type SessionTemplate } from './plan';

import { tr } from '@/i18n';

/**
 * Knee pain, scored 0 (none) to 10 (worst), read with the pain-monitoring model (Silbernagel 2007): pain up to 5
 * during training is acceptable as long as it settles by the next morning. Twice a day at most: the worst during
 * training, and the next morning.
 */

export type PainKind = 'session' | 'morning';
export type PainEntry = { date: ISODate; kind: PainKind; score: number };
export type KneeLight = 'green' | 'yellow' | 'red' | 'stop';

export const PAIN_HINT = '0 不疼 · 10 最疼';

/** Up to this in training: carry on as planned. */
export const PAIN_OK = 2;
/** Above this in training: cut the jumps. */
export const PAIN_LIMIT = 5;
/** This much at any time: stop jumping and have it looked at. */
export const PAIN_STOP = 7;
/** How far back the light reads, days: a training week. Older scores no longer say anything about today's knee. */
export const PAIN_WINDOW_DAYS = 7;

const RED_ACTION = '这次跳跃减半，不做跳深';
const STOP_ACTION = '暂停跳跃训练，找康复师或医生看一下；App 不做医疗判断';

type Read = { light: Exclude<KneeLight, 'stop'>; reason: string | null };

/** One session: its own pain, and the next morning's against the last morning before it. */
function readSession(session: PainEntry, mornings: PainEntry[]): Read {
  if (session.score > PAIN_LIMIT) return { light: 'red', reason: tr('训练中膝盖 {score} 分，超过 {PAIN_LIMIT} 分：{RED_ACTION}', { score: session.score, PAIN_LIMIT, RED_ACTION: tr(RED_ACTION) }) };
  // The morning before training is a baseline only from the same week.
  const weekAgo = addDays(session.date, -PAIN_WINDOW_DAYS);
  const nextDay = addDays(session.date, 1);
  let before: PainEntry | undefined;
  let after: PainEntry | undefined;
  for (let i = 0; i < mornings.length; i++) {
    const m = mornings[i];
    if (m.date <= session.date && m.date >= weekAgo) before = m;
    if (!after && m.date === nextDay) after = m;
  }
  if (before && after && after.score > before.score) return { light: 'red', reason: tr('今早膝盖 {score} 分，比练前（{score2} 分）高：{RED_ACTION}', { score: after.score, score2: before.score, RED_ACTION: tr(RED_ACTION) }) };
  // With nothing to compare with, the next morning still has to be within what the model accepts.
  if (!before && after && after.score > PAIN_LIMIT) return { light: 'red', reason: tr('今早膝盖 {score} 分，超过 {PAIN_LIMIT} 分：{RED_ACTION}', { score: after.score, PAIN_LIMIT, RED_ACTION: tr(RED_ACTION) }) };
  if (session.score > PAIN_OK) return { light: 'yellow', reason: tr('训练中膝盖 {score} 分：照常练，跳跃量先别加', { score: session.score }) };
  return { light: 'green', reason: null };
}

/**
 * The knee's light for training on `date`: from sessions in the {@link PAIN_WINDOW_DAYS} before that day and mornings
 * up to it, so logging today's session pain doesn't change today's plan. Null with nothing recorded that recently.
 */
export function kneeStatus(entries: PainEntry[], date: ISODate): { light: KneeLight; reasons: string[] } | null {
  const sorted = [...entries].sort((a, b) => compareISODate(a.date, b.date));
  const from = addDays(date, -PAIN_WINDOW_DAYS);
  const morningFrom = addDays(from, -PAIN_WINDOW_DAYS);
  const sessions = sorted.filter((e) => e.kind === 'session' && e.date < date && e.date >= from);
  // Mornings reach a week further back, as baselines for the sessions early in the window.
  const mornings = sorted.filter((e) => e.kind === 'morning' && e.date <= date && e.date >= morningFrom);
  const lastMorning = mornings.filter((e) => e.date >= from).at(-1);
  if (!sessions.length && !lastMorning) return null;

  const lastSession = sessions.at(-1);
  if (lastSession && lastSession.score >= PAIN_STOP) return { light: 'stop', reasons: [tr('训练中膝盖 {score} 分', { score: lastSession.score }), tr(STOP_ACTION)] };
  if (lastMorning && lastMorning.score >= PAIN_STOP) return { light: 'stop', reasons: [tr('今早膝盖 {score} 分', { score: lastMorning.score }), tr(STOP_ACTION)] };
  if (!lastSession) return { light: 'green', reasons: [] };

  const last = readSession(lastSession, mornings);
  const prev = sessions.length > 1 ? readSession(sessions.at(-2)!, mornings) : null;
  if (last.light === 'red' && prev?.light === 'red') return { light: 'stop', reasons: [tr('连续两次红色'), tr(STOP_ACTION)] };
  return { light: last.light, reasons: last.reason ? [last.reason] : [] };
}

export type PainIndex = {
  /** Whether `kneeStatus(entries, date)` is `'red'` or `'stop'` on `dayNum`, in O(log P). */
  isBadOnDay: (dayNum: number) => boolean;
};

function lowerBoundDay(items: { day: number }[], target: number): number {
  let lo = 0;
  let hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (items[mid].day < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function upperBoundDay(items: { day: number }[], target: number): number {
  let lo = 0;
  let hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (items[mid].day <= target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Pre-sorts pain entries once for O(log P) per-day batch lookups (`target.ts poorDays`). */
export function createPainIndex(entries: PainEntry[]): PainIndex {
  const sessions: { day: number; score: number }[] = [];
  const mornings: { day: number; score: number }[] = [];
  const sorted = [...entries].sort((a, b) => compareISODate(a.date, b.date));
  const firstMorningByDay = new Map<number, number>();
  for (let i = 0; i < sorted.length; i++) {
    const e = sorted[i];
    const day = dateToDayNum(e.date);
    if (!Number.isFinite(day)) continue;
    if (e.kind === 'session') sessions.push({ day, score: e.score });
    else {
      mornings.push({ day, score: e.score });
      if (!firstMorningByDay.has(day)) firstMorningByDay.set(day, e.score);
    }
  }
  return {
    isBadOnDay(dayNum: number): boolean {
      const from = dayNum - PAIN_WINDOW_DAYS;
      const sLo = lowerBoundDay(sessions, from);
      const sHi = lowerBoundDay(sessions, dayNum);
      const lastSession = sHi > sLo ? sessions[sHi - 1] : null;
      const mHi = upperBoundDay(mornings, dayNum);
      const lastMorning = mHi > 0 && mornings[mHi - 1].day >= from ? mornings[mHi - 1] : null;
      if (!lastSession && !lastMorning) return false;
      if (lastSession && lastSession.score >= PAIN_STOP) return true;
      if (lastMorning && lastMorning.score >= PAIN_STOP) return true;
      if (!lastSession) return false;
      if (lastSession.score > PAIN_LIMIT) return true;
      const bHi = upperBoundDay(mornings, lastSession.day);
      const before = bHi > 0 && mornings[bHi - 1].day >= lastSession.day - PAIN_WINDOW_DAYS ? mornings[bHi - 1].score : undefined;
      const after = firstMorningByDay.get(lastSession.day + 1);
      if (before != null && after != null && after > before) return true;
      if (before == null && after != null && after > PAIN_LIMIT) return true;
      return false;
    },
  };
}

const isDepthJump = (p: Prescription) => p.code === 'depth_jump';

/** Red: half the jumps and no depth jumps. Stop: no jumps at all. Green and yellow train as planned. */
export function adjustForKnee(session: SessionTemplate, light: KneeLight | null | undefined): { session: SessionTemplate; adjustments: Adjustment[] } {
  if (light !== 'red' && light !== 'stop') return { session, adjustments: [] };
  const adjustments: Adjustment[] = [];
  const items: Prescription[] = [];
  for (const p of session.items) {
    if (!isJump(p)) {
      items.push(p);
    } else if (light === 'stop' || isDepthJump(p)) {
      adjustments.push({ code: p.code, name: p.name, change: tr('今天取消'), cause: 'knee' });
    } else {
      const sets = Math.max(1, Math.round(p.sets / 2));
      if (sets !== p.sets) adjustments.push({ code: p.code, name: p.name, change: tr('{sets} 组 → {sets2} 组', { sets: p.sets, sets2: sets }), cause: 'knee' });
      items.push({ ...p, sets });
    }
  }
  return { session: { ...session, items }, adjustments };
}

/** NSCA ground contacts per session: beginner 80–100, intermediate 100–120, advanced 120–140. */
export const JUMP_GUIDE = { beginner: [80, 100], intermediate: [100, 120], advanced: [120, 140] } as const;
/** Past the advanced range: warn, without changing the plan. */
export const JUMP_WARN = JUMP_GUIDE.advanced[1];

/** The day's ground contacts against the guide. */
export function jumpVolumeNote(jumps: number): { text: string; warn: boolean } {
  if (jumps > JUMP_WARN) return { text: tr('今天跳了 {jumps} 次，超过 {JUMP_WARN} 次：膝盖受不了的话下次少跳一些', { jumps, JUMP_WARN }), warn: true };
  const g = JUMP_GUIDE;
  return {
    text: tr('今天跳了 {jumps} 次（NSCA 每节参考：初级 {beginner}，中级 {intermediate}，高级 {advanced}）', { jumps, beginner: g.beginner.join('–'), intermediate: g.intermediate.join('–'), advanced: g.advanced.join('–') }),
    warn: false,
  };
}

export function painProblem(score: number): string | null {
  return Number.isInteger(score) && score >= 0 && score <= 10 ? null : tr('疼痛按 0–10 分打，0 是不疼，10 是最疼');
}
