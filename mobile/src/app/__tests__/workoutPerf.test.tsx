// Verifies workout screen hot-path performance and concurrency safety:
// ticking/duplicating/removing/restoring sets & recording pain use incremental updates (0 DB reads)
// instead of full ~22-SQL reloads, guard against double-taps, handle DB errors, and flush SessionLoad on unmount without reloading.
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { Alert, Text, TextInput } from 'react-native';

import { migrate } from '@/db/migrations';
import { openMemoryDb } from '@/db/testing/memoryDb';
import * as trainingDb from '@/db/training';
import { getWorkout, listSets, startPlan } from '@/db/training';
import { toISODate } from '@/domain/dates';

import WorkoutScreen from '../workout/[date]';

let mockDb = openMemoryDb();
const mockRouter = { push: jest.fn(), back: jest.fn(), replace: jest.fn() };
let mockParams: Record<string, string> = {};

jest.mock('expo-sqlite', () => ({ useSQLiteContext: () => mockDb }));
const mockAthlete = { current: { id: 1, name: '我自己' } };
jest.mock('@/state/athlete', () => ({ useAthlete: () => mockAthlete }));
jest.mock('expo-haptics', () => ({
  selectionAsync: jest.fn(),
  notificationAsync: jest.fn(),
  impactAsync: jest.fn(),
  NotificationFeedbackType: { Success: 'success', Warning: 'warning' },
  ImpactFeedbackStyle: { Light: 'light', Medium: 'medium', Heavy: 'heavy' },
}));
jest.mock('expo-keep-awake', () => ({ useKeepAwake: jest.fn() }));
jest.mock('react-native-safe-area-context', () => jest.requireActual('react-native-safe-area-context/jest/mock').default);
jest.mock('expo-router', () => {
  const React = jest.requireActual('react');
  return {
    get router() {
      return mockRouter;
    },
    useLocalSearchParams: () => mockParams,
    useFocusEffect: (cb: () => void) => React.useEffect(cb, [cb]),
    Stack: { Screen: () => null },
  };
});

jest.useFakeTimers({
  now: new Date(2026, 9, 19, 10),
  doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask', 'hrtime', 'performance', 'requestAnimationFrame', 'cancelAnimationFrame', 'requestIdleCallback', 'cancelIdleCallback'],
});
const today = toISODate(new Date());

const mounted: ReactTestRenderer[] = [];

async function renderScreen(): Promise<ReactTestRenderer> {
  let r!: ReactTestRenderer;
  await act(async () => {
    r = create(<WorkoutScreen />);
  });
  await act(async () => {});
  mounted.push(r);
  return r;
}

function pressLabel(root: ReactTestInstance, label: string) {
  return root.find((n) => typeof n.props.onPress === 'function' && n.props.accessibilityLabel === label);
}

function pressText(root: ReactTestInstance, label: string) {
  return root.find((n) => typeof n.props.onPress === 'function' && n.findAllByType(Text).some((t) => [t.props.children].flat().join('') === label));
}

beforeEach(async () => {
  mockDb = openMemoryDb();
  await migrate(mockDb);
  await startPlan(mockDb, 1, { templateCode: 'jump-4-1', startDate: today, weekdays: [1, 3, 5] });
  mockParams = { date: today };
});

afterEach(() => {
  while (mounted.length) {
    const r = mounted.pop()!;
    act(() => {
      try {
        r.unmount();
      } catch {
        // already unmounted
      }
    });
  }
  jest.restoreAllMocks();
});

it('updates sets and pain incrementally with zero DB read queries instead of full reload', async () => {
  const r = await renderScreen();

  let readCount = 0;
  let dataWriteCount = 0;
  const origGetAll = mockDb.getAllAsync.bind(mockDb);
  const origGetFirst = mockDb.getFirstAsync.bind(mockDb);
  const origRun = mockDb.runAsync.bind(mockDb);
  mockDb.getAllAsync = (async (...args: Parameters<typeof origGetAll>) => {
    readCount += 1;
    return origGetAll(...args);
  }) as typeof mockDb.getAllAsync;
  mockDb.getFirstAsync = (async (...args: Parameters<typeof origGetFirst>) => {
    readCount += 1;
    return origGetFirst(...args);
  }) as typeof mockDb.getFirstAsync;
  mockDb.runAsync = (async (...args: Parameters<typeof origRun>) => {
    if (!args[0].includes('_local_sync_state')) dataWriteCount += 1;
    return origRun(...args);
  }) as typeof mockDb.runAsync;

  // Toggle set 1 on: 1 data write, 0 reads.
  await act(async () => {
    await pressLabel(r.root, '深蹲跳 第 1 组').props.onPress();
  });
  expect(dataWriteCount).toBe(1);
  expect(readCount).toBe(0);
  expect(pressLabel(r.root, '深蹲跳 第 1 组已完成').props.accessibilityState.checked).toBe(true);

  // Duplicate set 1: 1 data write, 0 reads.
  dataWriteCount = 0;
  readCount = 0;
  await act(async () => {
    await pressLabel(r.root, '复制 深蹲跳 第 1 组').props.onPress();
  });
  expect(dataWriteCount).toBe(1);
  expect(readCount).toBe(0);

  // Remove duplicated set 4: 1 data write, 0 reads.
  dataWriteCount = 0;
  readCount = 0;
  await act(async () => {
    await pressLabel(r.root, '删除 深蹲跳 第 4 组').props.onPress();
  });
  expect(dataWriteCount).toBe(1);
  expect(readCount).toBe(0);

  // Restore deleted set 4: 1 data write, 0 reads.
  dataWriteCount = 0;
  readCount = 0;
  await act(async () => {
    await pressLabel(r.root, '撤销删除').props.onPress();
  });
  expect(dataWriteCount).toBe(1);
  expect(readCount).toBe(0);

  // Finish workout then record knee pain: recordPain does 1 data write, 0 reads.
  jest.spyOn(Alert, 'alert').mockImplementation((_t, _m, buttons) => buttons?.find((b) => b.text === '结束')?.onPress?.());
  await act(async () => {
    await pressText(r.root, '完成训练').props.onPress();
  });
  await act(async () => {});

  dataWriteCount = 0;
  readCount = 0;
  await act(async () => {
    await pressLabel(r.root, '训练中膝盖最疼几分 4 分').props.onPress();
  });
  expect(dataWriteCount).toBe(1);
  expect(readCount).toBe(0);

  // Unmounting SessionLoad with unsaved minutes persists to DB without calling reload().
  const minutes = r.root.find((n) => n.type === TextInput && n.props.accessibilityLabel === '训练时长（分钟）');
  await act(async () => minutes.props.onChangeText('42'));
  dataWriteCount = 0;
  readCount = 0;
  await act(async () => {
    r.unmount();
  });
  mounted.splice(mounted.indexOf(r), 1);
  await act(async () => {});
  expect(dataWriteCount).toBe(1);
  expect(readCount).toBe(0);

  const plan = await origGetFirst<{ id: number }>('SELECT id FROM plan');
  const w = (await getWorkout(mockDb, plan!.id, today))!;
  expect(w.durationMin).toBe(42);
});

it('blocks concurrent double-taps on duplicate/toggle and surfaces DB errors cleanly', async () => {
  const r = await renderScreen();
  const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

  // First log set 1.
  await act(async () => {
    await pressLabel(r.root, '深蹲跳 第 1 组').props.onPress();
  });

  // Double-tap duplicate while logSet is in-flight: only 1 write executes.
  const origLogSet = trainingDb.logSet;
  const releases: (() => void)[] = [];
  const logSpy = jest.spyOn(trainingDb, 'logSet').mockImplementation(async (db, workoutId, s) => {
    await new Promise<void>((res) => {
      releases.push(res);
    });
    return origLogSet(db, workoutId, s);
  });

  const dupBtn = pressLabel(r.root, '复制 深蹲跳 第 1 组');
  await act(async () => {
    const p1 = dupBtn.props.onPress();
    const p2 = dupBtn.props.onPress();
    for (const rls of releases) rls();
    await Promise.all([p1, p2]);
  });
  expect(logSpy).toHaveBeenCalledTimes(1);

  // Inject a failure on toggle of set 2: Alert shown and lock released for retry.
  logSpy.mockRejectedValueOnce(new Error('disk full')).mockImplementation(origLogSet);
  await act(async () => {
    await pressLabel(r.root, '深蹲跳 第 2 组').props.onPress();
  });
  expect(alertSpy).toHaveBeenCalledWith('保存失败', expect.stringContaining('disk full'));

  // Retry succeeds.
  await act(async () => {
    await pressLabel(r.root, '深蹲跳 第 2 组').props.onPress();
  });
  const plan = await mockDb.getFirstAsync<{ id: number }>('SELECT id FROM plan');
  const w = (await getWorkout(mockDb, plan!.id, today))!;
  const sets = await listSets(mockDb, w.id);
  expect(sets.some((s) => s.exercise_code === 'squat_jump' && s.set_no === 2)).toBe(true);
  logSpy.mockRestore();
  errSpy.mockRestore();
});
