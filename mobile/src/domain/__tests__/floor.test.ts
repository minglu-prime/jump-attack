import { adjustmentBadge, applyBackup, BACKUPS, canSwap, formatClock, lastPrefill, nextSwaps, originCode, restRemaining, restSeconds, UNDO_MS, withSwaps, type LastPerformance } from '../floor';
import type { Prescription } from '../plan';

const depth: Prescription = { code: 'depth_jump', name: '跳深', kind: 'reactive', sets: 4, reps: 5, intense: true, jump: true };

describe('backup swaps', () => {
  it('pairs each floor alternate with an exercise the templates already have', () => {
    // Smith is the label the squat cues already give when there is no rack; the rest are template codes.
    expect(BACKUPS.back_squat.code).toBe('smith_squat');
    expect(BACKUPS.smith_squat.code).toBe('back_squat');
    expect(BACKUPS.depth_jump.code).toBe('box_jump');
    expect(BACKUPS.box_jump.code).toBe('depth_jump');
    expect(BACKUPS.trap_bar_jump.code).toBe('squat_jump');
    expect(BACKUPS.squat_jump.code).toBe('trap_bar_jump');
    expect(BACKUPS.hurdle_hop.code).toBe('pogo');
    expect(BACKUPS.pogo.code).toBe('hurdle_hop');
  });

  it('keeps the planned sets and reps when the movement changes', () => {
    const swapped = applyBackup(depth);
    expect(swapped).toMatchObject({ code: 'box_jump', name: '跳箱', sets: 4, reps: 5, intense: false });
    expect(applyBackup({ ...depth, code: 'rdl', kind: 'strength' })).toBeNull();

    const session = withSwaps([depth, { code: 'pogo', name: 'Pogo 跳', kind: 'reactive', sets: 3, reps: 15 }], { depth_jump: 'box_jump' });
    expect(session.map((p) => [p.code, p.sets, p.reps])).toEqual([
      ['box_jump', 4, 5],
      ['pogo', 3, 15],
    ]);
    expect(withSwaps([depth], {})[0].code).toBe('depth_jump');
    expect(withSwaps([depth], { depth_jump: 'not_an_exercise' })[0].code).toBe('depth_jump');
  });

  it('refuses a swap onto an exercise already in the session and records a round trip', () => {
    expect(canSwap([{ code: 'depth_jump' }, { code: 'box_jump' }], 'depth_jump')).toBe(false);
    expect(canSwap([{ code: 'pogo' }], 'pogo')).toBe(true);
    expect(canSwap([{ code: 'rdl' }], 'rdl')).toBe(false);

    const swapped = nextSwaps({}, 'back_squat', 'smith_squat');
    expect(swapped).toEqual({ back_squat: 'smith_squat' });
    expect(originCode(swapped, 'smith_squat')).toBe('back_squat');
    expect(nextSwaps(swapped, 'back_squat', 'back_squat')).toEqual({});
    expect(originCode({}, 'back_squat')).toBe('back_squat');
  });
});

describe('last set prefill', () => {
  const performed: Record<string, LastPerformance> = {
    back_squat: { reps: 4, load_kg: null },
    smith_squat: { reps: 3, load_kg: 60 },
  };

  it('uses this exercise’s latest reps and the last weight that was not empty', () => {
    // The latest back squat was bodyweight; an earlier loaded set still supplies the bar.
    expect(lastPrefill('back_squat', performed, { back_squat: 90 })).toEqual({ reps: 4, loadKg: 90 });
    // Smith has its own last set, so it does not borrow the back squat's reps.
    expect(lastPrefill('smith_squat', performed, { smith_squat: 60 })).toEqual({ reps: 3, loadKg: 60 });
    // A Smith day with no Smith history yet borrows the back squat.
    expect(lastPrefill('smith_squat', { back_squat: { reps: 5, load_kg: 100 } }, { back_squat: 100 })).toEqual({ reps: 5, loadKg: 100 });
    expect(lastPrefill('pogo', {}, {})).toEqual({ reps: null, loadKg: null });
  });
});

describe('rest', () => {
  it('follows the rest written on the exercise, otherwise a rest that fits the work', () => {
    // templates.ts: depth jumps and approach jumps "每次休息 1 分钟"; 20 m sprints "休息 2 分钟".
    expect(restSeconds({ code: 'depth_jump', kind: 'reactive' })).toBe(60);
    expect(restSeconds({ code: 'approach_jump', kind: 'transfer' })).toBe(60);
    expect(restSeconds({ code: 'sprint_20', kind: 'transfer' })).toBe(120);
    expect(restSeconds({ code: 'back_squat', kind: 'strength' })).toBe(180);
    expect(restSeconds({ code: 'smith_squat', kind: 'strength' })).toBe(180);
    expect(restSeconds({ code: 'squat_jump', kind: 'plyo' })).toBe(90);
    expect(restSeconds({ code: 'pogo', kind: 'reactive' })).toBe(90);
    expect(restSeconds({ code: 'calf_raise', kind: 'accessory' })).toBe(60);
    expect(restSeconds({ code: 'penultimate_step', kind: 'technique' })).toBe(60);
  });

  it('counts whole seconds down to a clock and keeps undo for about five seconds', () => {
    expect(restRemaining(10_000, 8_200)).toBe(2);
    expect(restRemaining(10_000, 10_000)).toBe(0);
    expect(restRemaining(10_000, 11_000)).toBe(0);
    expect(formatClock(180)).toBe('3:00');
    expect(formatClock(90)).toBe('1:30');
    expect(formatClock(125)).toBe('2:05');
    expect(formatClock(0)).toBe('0:00');
    expect(UNDO_MS).toBe(5000);
  });
});

describe('adjustment badge', () => {
  it('reuses the stored volume change and the fatigue or knee reason, in one line', () => {
    expect(
      adjustmentBadge({
        change: '4 组 → 3 组',
        reason: 'CMJ 比近期均值低 8%；训练中膝盖 6 分',
        kneeReasons: ['训练中膝盖 6 分'],
        eased: false,
        stateLabel: '差',
      }),
    ).toBe('4 组 → 3 组，CMJ 比近期均值低 8%');

    expect(
      adjustmentBadge({
        change: '今天取消',
        cause: 'knee',
        reason: null,
        kneeReasons: ['训练中膝盖 6 分，超过 5 分：这次跳跃减半'],
        eased: true,
        stateLabel: '差',
      }),
    ).toBe('今天取消，训练中膝盖 6 分，超过 5 分');

    expect(adjustmentBadge({ change: '4 组 → 3 组', reason: null, kneeReasons: [], eased: false, stateLabel: null })).toBe('4 组 → 3 组');
  });

  it('says the day eased the bar only when nothing else already cut the exercise', () => {
    expect(adjustmentBadge({ change: null, reason: null, kneeReasons: [], eased: true, stateLabel: '一般' })).toBe('今天状态一般，负荷下调');
    expect(adjustmentBadge({ change: null, reason: null, kneeReasons: [], eased: false, stateLabel: '好' })).toBeNull();
    expect(adjustmentBadge({ change: null, reason: null, kneeReasons: [], eased: true, stateLabel: null })).toBeNull();
  });
});
