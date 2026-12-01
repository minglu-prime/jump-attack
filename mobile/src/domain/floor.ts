import type { ItemKind, Prescription } from './plan';

import { localized, tr } from '@/i18n';

/**
 * Gym-floor logging: one-tap equipment swaps, the rest between sets, and a one-line reason for today's
 * load or volume. Swaps only retarget an exercise the templates already have (plus the Smith-machine
 * label the squat cues already mention). Sets and reps stay on the prescription; only the movement changes.
 */

type Backup = {
  code: string;
  name: string;
  kind: ItemKind;
  cue: string;
  loaded?: boolean;
  jump?: boolean;
  /** False clears a maximal tag when the alternate is not maximal (a depth jump swapped for a box jump). */
  intense?: boolean;
};

export const BACKUPS: Record<string, Backup> = {
  back_squat: { code: 'smith_squat', name: '史密斯机深蹲', kind: 'strength', cue: '没有深蹲架，用史密斯机，下到大腿平行', intense: false },
  smith_squat: { code: 'back_squat', name: '杠铃后蹲', kind: 'strength', cue: '没有深蹲架就用史密斯机', intense: false },
  depth_jump: { code: 'box_jump', name: '跳箱', kind: 'plyo', cue: '落在箱上要轻，走下来不跳下来', jump: true, intense: false },
  box_jump: { code: 'depth_jump', name: '跳深', kind: 'reactive', cue: '用跳深测试找到的最佳箱高，一触地就起跳，每次休息 1 分钟', jump: true, intense: true },
  trap_bar_jump: { code: 'squat_jump', name: '深蹲跳', kind: 'transfer', cue: '每次落地站稳再跳，追求高度', jump: true, intense: false },
  squat_jump: { code: 'trap_bar_jump', name: '六角杠铃跳', kind: 'transfer', cue: '用后蹲 1RM 的 20–30%，每次都全力跳', loaded: true, jump: true, intense: false },
  hurdle_hop: { code: 'pogo', name: 'Pogo 跳', kind: 'reactive', cue: '膝盖微屈，靠脚踝弹，触地越短越好', jump: true, intense: false },
  pogo: { code: 'hurdle_hop', name: '连续跨栏跳', kind: 'reactive', cue: '栏高到膝盖下方，落地即起，不要停顿', jump: true, intense: false },
};

localized(BACKUPS, 'name', 'cue');

/** The back squat and its Smith label share one 1RM. Every other code is its own lift. */
export function loadFamily(code: string): string {
  return code === 'smith_squat' ? 'back_squat' : code;
}

export type LastPerformance = { reps: number; load_kg: number | null };

/**
 * Reps from the latest set of this exercise (or its Smith / back-squat twin), and the last weight that
 * was actually on the bar. A later bodyweight set must not wipe the weight `lastLoads` still remembers.
 */
export function lastPrefill(code: string, performed: Record<string, LastPerformance>, loads: Record<string, number | undefined>): { reps: number | null; loadKg: number | null } {
  const kin = code === 'smith_squat' ? 'back_squat' : code === 'back_squat' ? 'smith_squat' : null;
  const row = performed[code] ?? (kin ? performed[kin] : undefined);
  const loadKg = loads[code] ?? (kin ? loads[kin] : undefined) ?? null;
  return { reps: row?.reps ?? null, loadKg };
}

function overlay(p: Prescription, alt: Backup): Prescription {
  return {
    ...p,
    code: alt.code,
    name: alt.name,
    kind: alt.kind,
    cue: alt.cue,
    loaded: alt.loaded === true ? true : undefined,
    jump: alt.jump ?? p.jump,
    intense: alt.intense ?? p.intense,
    sets: p.sets,
    reps: p.reps,
    rpe: p.rpe,
    perSide: p.perSide,
  };
}

/** The same prescription with the backup movement, or null when this exercise has no alternate. */
export function applyBackup(p: Prescription): Prescription | null {
  const alt = BACKUPS[p.code];
  return alt ? overlay(p, alt) : null;
}

/** Applies a workout's saved swaps. Keys are the planned codes; unknown targets are left alone. */
export function withSwaps(items: Prescription[], swaps: Record<string, string>): Prescription[] {
  return items.map((p) => {
    const to = swaps[p.code];
    if (!to) return p;
    const alt = Object.values(BACKUPS).find((b) => b.code === to);
    return alt ? overlay(p, alt) : p;
  });
}

/** False when the alternate is already another exercise today, so two cards would share one code. */
export function canSwap(items: { code: string }[], code: string): boolean {
  const alt = BACKUPS[code];
  return alt != null && items.every((i) => i.code !== alt.code);
}

/** The planned code a displayed code was swapped from, or the code itself when it was not. */
export function originCode(swaps: Record<string, string>, current: string): string {
  for (const [from, to] of Object.entries(swaps)) if (to === current) return from;
  return current;
}

/** The swaps map after sending `origin` to `toCode`. Swapping back to the planned code drops the entry. */
export function nextSwaps(swaps: Record<string, string>, origin: string, toCode: string): Record<string, string> {
  const next = { ...swaps };
  if (toCode === origin) delete next[origin];
  else next[origin] = toCode;
  return next;
}

/**
 * Rest between sets, in seconds. Depth jumps and approach jumps say "每次休息 1 分钟" and the 20 m sprint
 * says "休息 2 分钟" (templates.ts). Strength work rests 3 minutes so the next heavy set is fresh. Other
 * jumps rest 90 seconds; accessories and technique rest a minute.
 */
export function restSeconds(p: { code: string; kind: string }): number {
  if (p.code === 'sprint_20') return 120;
  if (p.code === 'depth_jump' || p.code === 'approach_jump') return 60;
  if (p.kind === 'strength') return 180;
  if (p.kind === 'plyo' || p.kind === 'reactive' || p.kind === 'transfer') return 90;
  return 60;
}

/** How long a deleted set can be put back, about five seconds: long enough to hit with one hand. */
export const UNDO_MS = 5000;

/** Whole seconds left until `endsAt`, never negative. */
export function restRemaining(endsAtMs: number, nowMs: number): number {
  return Math.max(0, Math.ceil((endsAtMs - nowMs) / 1000));
}

/** `90` → `1:30`. Digits only, so the clock does not need a translation. */
export function formatClock(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function shortWhy(text: string): string {
  const head = text.split(/[；;]/)[0]?.split(/[：:]/)[0]?.trim();
  return head || text.trim();
}

/**
 * One line for why this exercise's load or volume moved today. The volume change and the knee/fatigue
 * text are the ones the plan already stored; a lighter bar with no volume cut uses the day's state label.
 * Nothing here decides a new cut.
 */
export function adjustmentBadge(input: {
  change: string | null;
  cause?: 'knee';
  reason: string | null;
  kneeReasons: string[];
  eased: boolean;
  stateLabel: string | null;
}): string | null {
  if (input.change) {
    const pool =
      input.cause === 'knee'
        ? input.kneeReasons
        : (input.reason ?? '')
            .split(/[；;]/)
            .map((s) => s.trim())
            .filter((s) => s && !input.kneeReasons.includes(s));
    const why = pool[0] ? shortWhy(pool[0]) : '';
    return why ? tr('{change}，{why}', { change: input.change, why }) : input.change;
  }
  if (input.eased && input.stateLabel) return tr('今天状态{STATE_LABEL}，负荷下调', { STATE_LABEL: input.stateLabel });
  return null;
}
