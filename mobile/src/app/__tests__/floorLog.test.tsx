// Drives the gym-floor logging actions against a real in-memory database: prefill, duplicate, undo, swap, rest.
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import * as Haptics from 'expo-haptics';
import { StyleSheet, Text, TextInput } from 'react-native';

import { migrate } from '@/db/migrations';
import { openMemoryDb } from '@/db/testing/memoryDb';
import { getWorkout, listSets, startPlan, startWorkout } from '@/db/training';
import { addVbtSet } from '@/db/vbt';
import { addDays, toISODate } from '@/domain/dates';
import { adjustForReadiness, planDay } from '@/domain/plan';
import { colors } from '@/theme';
import { loadTraining } from '@/state/training';

import WorkoutScreen from '../workout/[date]';

const mockDb = openMemoryDb();
const mockAwake = jest.fn();
let mockParams: Record<string, string> = {};

jest.mock('expo-sqlite', () => ({ useSQLiteContext: () => mockDb }));
const mockAthlete = { current: { id: 1, name: '我自己' } }; // stable, like the real provider's state
jest.mock('@/state/athlete', () => ({ useAthlete: () => mockAthlete }));
jest.mock('expo-haptics', () => ({
  selectionAsync: jest.fn(),
  notificationAsync: jest.fn(),
  impactAsync: jest.fn(),
  NotificationFeedbackType: { Success: 'success' },
  ImpactFeedbackStyle: { Heavy: 'heavy' },
}));
jest.mock('expo-keep-awake', () => ({ useKeepAwake: (tag?: string) => mockAwake(tag) }));
jest.mock('react-native-safe-area-context', () => jest.requireActual('react-native-safe-area-context/jest/mock').default);
jest.mock('expo-router', () => {
  const React = jest.requireActual('react');
  return {
    router: { push: jest.fn(), back: jest.fn(), replace: jest.fn() },
    useLocalSearchParams: () => mockParams,
    useFocusEffect: (cb: () => void) => React.useEffect(cb, [cb]),
    Stack: { Screen: () => null },
  };
});

// Monday 2026-10-19. Timeouts are faked so the rest clock and the undo bar can be stepped.
jest.useFakeTimers({
  now: new Date(2026, 9, 19, 10),
  doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'queueMicrotask', 'hrtime', 'performance'],
});
const today = toISODate(new Date());

const mounted: ReactTestRenderer[] = [];

function texts(root: ReactTestInstance): string {
  return root
    .findAllByType(Text)
    .map((t) => [t.props.children].flat(Infinity).filter((c) => typeof c === 'string' || typeof c === 'number').join(''))
    .join('\n');
}

function inputs(root: ReactTestInstance, label: string): ReactTestInstance[] {
  return root.findAll((n) => n.type === TextInput && n.props.accessibilityLabel === label);
}

async function render(): Promise<ReactTestRenderer> {
  let r!: ReactTestRenderer;
  await act(async () => {
    r = create(<WorkoutScreen />);
  });
  await act(async () => {});
  mounted.push(r);
  return r;
}

async function pressLabel(root: ReactTestInstance, label: string) {
  const node = root.find((n) => typeof n.props.onPress === 'function' && n.props.accessibilityLabel === label);
  await act(async () => {
    await node.props.onPress();
  });
  await act(async () => {});
}

async function workout() {
  const plan = await mockDb.getFirstAsync<{ id: number }>('SELECT id FROM plan');
  return (await getWorkout(mockDb, plan!.id, today))!;
}

beforeAll(async () => {
  await migrate(mockDb);
  await startPlan(mockDb, 1, { templateCode: 'jump-4-1', startDate: today, weekdays: [1, 3, 5] });
});

afterEach(() => {
  while (mounted.length) {
    const r = mounted.pop()!;
    act(() => {
      try {
        r.unmount();
      } catch {
        // Already left the screen.
      }
    });
  }
});

it('prefills last session reps and weight', async () => {
  const plan = await mockDb.getFirstAsync<{ id: number }>('SELECT id FROM plan');
  const past = await startWorkout(mockDb, { planId: plan!.id, date: '2026-10-12', sessionCode: 'A', readiness: 'ready', cmjDrop: null, adjustments: [] });
  await mockDb.runAsync(
    'INSERT INTO set_log (workout_id, exercise_code, set_no, reps, load_kg) VALUES (?, ?, 1, 3, 80), (?, ?, 1, 6, NULL)',
    past.id,
    'back_squat',
    past.id,
    'squat_jump',
  );

  mockParams = { date: today };
  const r = await render();
  // Squat jump is first: its reps, not the prescribed 5. Back squat is the first weighted exercise.
  expect(inputs(r.root, '次')[0].props.placeholder).toBe('6');
  expect(inputs(r.root, '次')[3].props.placeholder).toBe('3');
  expect(inputs(r.root, 'kg')[0].props.placeholder).toBe('80');
});

it('keeps the VBT suggestion ahead of that last weight', async () => {
  await addVbtSet(mockDb, 1, 'vbt-floor', 'vbt_squat', { load: 60, v: 1.0, reps: 3, source: 'manual' });
  await addVbtSet(mockDb, 1, 'vbt-floor', 'vbt_squat', { load: 80, v: 0.8, reps: 3, source: 'manual' });
  await addVbtSet(mockDb, 1, 'vbt-floor', 'vbt_squat', { load: 100, v: 0.6, reps: 2, source: 'manual' });
  mockParams = { date: today };
  const r = await render();
  const line = texts(r.root).split('\n').find((l) => l.includes('1RM') && l.includes('建议'));
  const eased = line?.match(/减到 (\d+(?:\.\d+)?) kg/);
  const base = line?.match(/建议 (\d+(?:\.\d+)?) kg/);
  const kg = (eased ?? base)?.[1];
  expect(kg).toBeTruthy();
  expect(inputs(r.root, 'kg')[0].props.placeholder).toBe(kg);
  expect(kg).not.toBe('80');
  // Reps are not part of the 1RM line, so last time's 3 still fills them.
  expect(inputs(r.root, '次')[3].props.placeholder).toBe('3');
});

it('duplicates a set onto the next number and puts a deleted set back until the bar leaves', async () => {
  mockParams = { date: today };
  const r = await render();
  await pressLabel(r.root, '深蹲跳 第 1 组');
  // Plyo rest is 90s, started because the set was logged.
  expect(texts(r.root)).toContain('休息 1:30');

  await pressLabel(r.root, '复制 深蹲跳 第 1 组');
  let sets = await listSets(mockDb, (await workout()).id);
  // Three sets were planned, so the copy is set 4, with the reps that were logged (last time's 6).
  expect(sets.filter((s) => s.exercise_code === 'squat_jump').map((s) => [s.set_no, s.reps])).toEqual([
    [1, 6],
    [4, 6],
  ]);

  await pressLabel(r.root, '删除 深蹲跳 第 4 组');
  expect(texts(r.root)).toContain('已删除第 4 组');
  expect(await listSets(mockDb, (await workout()).id)).toEqual([expect.objectContaining({ exercise_code: 'squat_jump', set_no: 1 })]);

  await pressLabel(r.root, '撤销删除');
  sets = await listSets(mockDb, (await workout()).id);
  expect(sets.filter((s) => s.exercise_code === 'squat_jump').map((s) => s.set_no)).toEqual([1, 4]);

  await pressLabel(r.root, '删除 深蹲跳 第 4 组');
  await act(async () => {
    jest.advanceTimersByTime(4999);
  });
  expect(texts(r.root)).toContain('已删除第 4 组');
  await act(async () => {
    jest.advanceTimersByTime(1);
  });
  expect(texts(r.root)).not.toContain('已删除第 4 组');
  expect((await listSets(mockDb, (await workout()).id)).filter((s) => s.exercise_code === 'squat_jump').map((s) => s.set_no)).toEqual([1]);
});

it('swaps to the backup and still shows that movement after a reload', async () => {
  mockParams = { date: today };
  const r = await render();
  await pressLabel(r.root, '杠铃后蹲 第 1 组');
  await pressLabel(r.root, '换成史密斯机深蹲');
  const logged = (await listSets(mockDb, (await workout()).id)).find((s) => s.set_no === 1 && s.reps === 3);
  expect(logged).toMatchObject({ exercise_code: 'smith_squat', reps: 3 });
  expect((await workout()).swaps).toEqual({ back_squat: 'smith_squat' });

  act(() => r.unmount());
  mounted.splice(mounted.indexOf(r), 1);
  const again = await render();
  expect(texts(again.root)).toContain('史密斯机深蹲');
  expect(texts(again.root)).toContain('换成杠铃后蹲');
  const box = again.root.find((n) => n.props.accessibilityRole === 'checkbox' && n.props.accessibilityLabel === '史密斯机深蹲 第 1 组已完成');
  expect(box.props.accessibilityState.checked).toBe(true);
});

it('does not offer a swap onto an exercise already in the session', async () => {
  mockParams = { date: addDays(today, 2) };
  const r = await render();
  const labels = r.root.findAll((n) => typeof n.props.accessibilityLabel === 'string').map((n) => n.props.accessibilityLabel as string);
  expect(labels.some((l) => l.startsWith('换成') && (l.includes('跳箱') || l.includes('跳深') || l.includes('跌落跳')))).toBe(false);
  expect(labels).toContain('换成连续跨栏跳');
});

it('counts a rest down, keeps the screen awake, then flashes', async () => {
  mockAwake.mockClear();
  (Haptics.notificationAsync as jest.Mock).mockClear();
  (Haptics.impactAsync as jest.Mock).mockClear();
  mockParams = { date: today };
  const r = await render();
  expect(mockAwake).not.toHaveBeenCalled();

  await pressLabel(r.root, '开始单腿提踵的休息');
  expect(mockAwake).toHaveBeenCalledWith('workout-rest');
  expect(texts(r.root)).toContain('休息 1:00');

  await pressLabel(r.root, '跳过休息');
  expect(texts(r.root)).not.toContain('休息结束');
  expect(Haptics.notificationAsync).not.toHaveBeenCalled();

  await pressLabel(r.root, '开始单腿提踵的休息');
  await act(async () => {
    jest.advanceTimersByTime(60_000);
  });
  expect(texts(r.root)).toContain('休息结束');
  expect(Haptics.notificationAsync).toHaveBeenCalledWith('success');
  expect(Haptics.impactAsync).toHaveBeenCalledWith('heavy');
  const flash = r.root.find((n) => n.props.accessibilityLabel === '休息结束');
  expect(StyleSheet.flatten(flash.props.style).backgroundColor).toBe(colors.text);
  expect(StyleSheet.flatten(r.root.findAllByType(Text).find((t) => texts(t).includes('休息结束'))!.props.style).color).toBe(colors.bg);
});

it('shows why a cut exercise was cut, on one line', async () => {
  const data = await loadTraining(mockDb, 1);
  const friday = addDays(today, 4);
  const planned = planDay(data!.template, data!.plan, friday)!;
  const cut = adjustForReadiness(planned.session, 'fatigued');
  await startWorkout(mockDb, {
    planId: data!.plan.id,
    date: friday,
    sessionCode: planned.session.code,
    readiness: 'fatigued',
    cmjDrop: 0.08,
    adjustments: cut.adjustments,
    reason: 'CMJ 比近期均值低 8%',
  });
  mockParams = { date: friday };
  const r = await render();
  const trap = cut.adjustments.find((a) => a.code === 'trap_bar_jump')!;
  expect(texts(r.root)).toContain(`${trap.change}，CMJ 比近期均值低 8%`);
});
