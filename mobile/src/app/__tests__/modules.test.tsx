// Drives the speed, mobility, recovery and VBT screens, and the training tab's use of their data, against an in-memory database.
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { Alert, Text, TextInput, type AlertButton } from 'react-native';

import { saveRecoveryDay } from '@/db/recovery';
import { migrate } from '@/db/migrations';
import { addTrial, ensureSession, listSessionResults, listTrials } from '@/db/repo';
import { openMemoryDb } from '@/db/testing/memoryDb';
import { getActivePlan, getWorkout, listSets, startPlan } from '@/db/training';
import { addVbtSet, listVbtSets } from '@/db/vbt';
import { addDays, toISODate } from '@/domain/dates';

import Home from '../(tabs)/index';
import Train from '../(tabs)/train';
import MetricHistory from '../history/[metric]';
import ManualEntry from '../measure/entry';
import Result from '../measure/result';
import MobilityEntry from '../mobility/[test]';
import Mobility from '../mobility/index';
import HealthImportGuide from '../recovery/health';
import Recovery from '../recovery/index';
import SpeedTests from '../speed/index';
import VbtSession from '../vbt/[lift]';
import WorkoutScreen from '../workout/[date]';

const mockDb = openMemoryDb();
const mockRouter = { push: jest.fn(), back: jest.fn(), replace: jest.fn(), dismiss: jest.fn(), dismissTo: jest.fn(), dismissAll: jest.fn() };
let mockParams: Record<string, string> = {};

jest.mock('expo-sqlite', () => ({ useSQLiteContext: () => mockDb }));
const mockAthlete = { current: { id: 1, name: '我自己' } };
jest.mock('@/state/athlete', () => ({ useAthlete: () => mockAthlete }));
jest.mock('expo-haptics', () => ({ selectionAsync: jest.fn(), notificationAsync: jest.fn(), impactAsync: jest.fn(), NotificationFeedbackType: { Success: 'success' }, ImpactFeedbackStyle: { Heavy: 'heavy' } }));
jest.mock('expo-keep-awake', () => ({ useKeepAwake: jest.fn() }));
jest.mock('expo-sensors', () => ({ Accelerometer: { isAvailableAsync: async () => false, setUpdateInterval: jest.fn(), addListener: jest.fn() } }));
let mockClipboard = '';
jest.mock('expo-clipboard', () => ({ getStringAsync: async () => mockClipboard, setStringAsync: async (t: string) => void (mockClipboard = t) }));
const mockKv = new Map<string, string>();
jest.mock('expo-sqlite/kv-store', () => ({
  __esModule: true,
  default: {
    getItem: async (k: string) => mockKv.get(k) ?? null,
    setItem: async (k: string, v: string) => void mockKv.set(k, v),
    removeItem: async (k: string) => void mockKv.delete(k),
  },
}));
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
    Link: ({ children }: { children: React.ReactNode }) => children,
  };
});

// Monday 2026-10-19, 10:00. Only Date is faked.
jest.useFakeTimers({
  now: new Date(2026, 9, 19, 10),
  doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask', 'hrtime', 'performance', 'requestAnimationFrame', 'cancelAnimationFrame', 'requestIdleCallback', 'cancelIdleCallback'],
});
const today = toISODate(new Date());

function texts(root: ReactTestInstance): string {
  return root
    .findAllByType(Text)
    .map((t) => [t.props.children].flat(Infinity).filter((c) => typeof c === 'string' || typeof c === 'number').join(''))
    .join('\n');
}

function pressable(root: ReactTestInstance, label: string): ReactTestInstance {
  return root.find((n) => typeof n.props.onPress === 'function' && (n.props.accessibilityLabel === label || n.findAllByType(Text).some((t) => [t.props.children].flat().includes(label))));
}

function input(root: ReactTestInstance, label: string): ReactTestInstance {
  return root.findAll((n) => n.type === TextInput && n.props.accessibilityLabel === label)[0];
}

async function type(root: ReactTestInstance, label: string, value: string) {
  await act(async () => input(root, label).props.onChangeText(value));
}

async function press(root: ReactTestInstance, label: string) {
  await act(async () => pressable(root, label).props.onPress());
  await act(async () => {});
}

const mounted: ReactTestRenderer[] = [];

async function render(el: React.ReactElement): Promise<ReactTestRenderer> {
  let r!: ReactTestRenderer;
  await act(async () => {
    r = create(el);
  });
  await act(async () => {});
  mounted.push(r);
  return r;
}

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

beforeAll(async () => {
  await migrate(mockDb);
});

beforeEach(() => {
  for (const f of Object.values(mockRouter)) f.mockClear();
});

it('opens every module from the home screen', async () => {
  const r = await render(<Home />);
  expect(texts(r.root)).not.toContain('即将上线');
});

describe('jumps', () => {
  it('reports an approach-touch test as the mean of its best three jumps', async () => {
    await ensureSession(mockDb, 'touch-6', 1, 'approach_touch');
    for (const value of [312, 318, 310, 316, 317, 315]) await addTrial(mockDb, { session_id: 'touch-6', value, detail: { source: 'manual' } });
    mockParams = { metric: 'approach_touch', session: 'touch-6' };
    const r = await render(<Result />);
    expect(texts(r.root)).toContain('助跑摸高 · 最好 3 跳均值');
    expect(texts(r.root)).toContain('317.0'); // (318 + 317 + 316) ÷ 3
  });

  it('takes a typed CMJ height from another app and marks it as typed in', async () => {
    mockParams = { metric: 'cmj', session: 'cmj-typed' };
    const entry = await render(<ManualEntry />);
    expect(texts(entry.root)).toContain('My Jump');
    await type(entry.root, 'CMJ 反向跳（cm）', '41,2');
    await press(entry.root, '保存这一次');

    const result = await render(<Result />);
    expect(texts(result.root)).toContain('41.2');
    expect(texts(result.root)).toContain('含手动输入的成绩');
  });

  it('rejects a jump height no one can reach', async () => {
    mockParams = { metric: 'sj', session: 'sj-typed' };
    const entry = await render(<ManualEntry />);
    await type(entry.root, 'SJ 蹲跳（cm）', '150');
    expect(pressable(entry.root, '保存这一次').props.disabled).toBe(true);
  });
});

describe('speed', () => {
  it('starts a sprint test, takes a typed time and keeps the fastest attempt', async () => {
    const list = await render(<SpeedTests />);
    await press(list.root, '30 m 冲刺');
    expect(mockRouter.push).toHaveBeenCalledWith({ pathname: '/measure/capture', params: { metric: 'sprint_30', session: expect.any(String) } });

    mockParams = { metric: 'sprint_30', session: 'sprint-a' };
    for (const time of ['4,42', '4.36']) {
      const entry = await render(<ManualEntry />);
      await type(entry.root, '30 m 冲刺（s）', time);
      await press(entry.root, '保存这一次');
    }
    expect(mockRouter.replace).toHaveBeenCalledWith({ pathname: '/measure/result', params: { metric: 'sprint_30', session: 'sprint-a' } });

    const result = await render(<Result />);
    expect(texts(result.root)).toContain('4.36');
    expect(texts(result.root)).toContain('含手动输入的成绩');
    await press(result.root, '完成');
    expect(mockRouter.dismissTo).toHaveBeenCalledWith('/speed');
  });

  it('celebrates a time that beats every earlier session, and only then', async () => {
    // sprint-a above holds the best so far, 4.36 s.
    mockParams = { metric: 'sprint_30', session: 'sprint-c' };
    const entry = await render(<ManualEntry />);
    await type(entry.root, '30 m 冲刺（s）', '4.30');
    await press(entry.root, '保存这一次');
    const record = await render(<Result />);
    expect(texts(record.root)).toContain('新纪录');
    expect(texts(record.root)).toContain('快了 0.06 s');

    mockParams = { metric: 'sprint_30', session: 'sprint-d' };
    const slower = await render(<ManualEntry />);
    await type(slower.root, '30 m 冲刺（s）', '4.40');
    await press(slower.root, '保存这一次');
    expect(texts((await render(<Result />)).root)).not.toContain('新纪录');
  });

  it('asks how a typed time was taken, and compares it only with times taken the same way', async () => {
    for (const [session, at, value] of [['sp-v1', '2026-10-01T10:00:00.000Z', 1.82], ['sp-v2', '2026-10-08T10:00:00.000Z', 1.8]] as const) {
      await ensureSession(mockDb, session, 1, 'sprint_10');
      await mockDb.runAsync('UPDATE test_session SET started_at = ? WHERE id = ?', at, session);
      await addTrial(mockDb, { session_id: session, value, fps: 240, detail: { source: 'video' } });
    }
    mockParams = { metric: 'sprint_10', session: 'sp-hand' };
    const entry = await render(<ManualEntry />);
    expect(texts(entry.root)).toContain('怎么计时的');
    await press(entry.root, '秒表');
    await type(entry.root, '10 m 冲刺（s）', '1.62');
    await press(entry.root, '保存这一次');
    expect((await listTrials(mockDb, 'sp-hand'))[0].detail).toEqual({ source: 'manual', timing: 'stopwatch' });

    mockParams = { metric: 'sprint_10' };
    const history = await render(<MetricHistory />);
    const t = texts(history.root);
    // 1.62 by hand after 1.80 on video is a method change, not a 0.18 s gain: no change shown for it.
    expect(t).not.toContain('−0.18');
    expect(t).not.toContain('首次以来');
    expect(t).toContain('秒表计时，只和秒表计时的成绩比较');
    // The two filmed sprints still compare with each other.
    expect(t).toContain('−0.02');
  });

  it('opens a past result from the history to fix a typo or delete an attempt', async () => {
    mockParams = { metric: 'sprint_10' };
    const history = await render(<MetricHistory />);
    await press(history.root, '2026-10-19 的记录');
    expect(mockRouter.push).toHaveBeenCalledWith({ pathname: '/measure/result', params: { metric: 'sprint_10', session: 'sp-hand', from: 'history' } });

    mockParams = { metric: 'sprint_10', session: 'sp-hand', from: 'history' };
    const result = await render(<Result />);
    expect(texts(result.root)).not.toContain('再测一次');
    await press(result.root, '改第 1 次');
    await type(result.root, '第 1 次（s）', '0.6');
    expect(texts(result.root)).toContain('一般在');
    expect(pressable(result.root, '保存修改').props.disabled).toBe(true);
    await type(result.root, '第 1 次（s）', '1,65');
    await press(result.root, '保存修改');
    expect((await listTrials(mockDb, 'sp-hand')).map((t) => t.value)).toEqual([1.65]);
    expect(texts(result.root)).toContain('1.65');

    // A filmed attempt can be deleted but not typed over.
    mockParams = { metric: 'sprint_10', session: 'sp-v2', from: 'history' };
    const filmed = await render(<Result />);
    expect(filmed.root.findAll((n) => n.props.accessibilityLabel === '改第 1 次')).toHaveLength(0);
    expect(filmed.root.findAll((n) => n.props.accessibilityLabel === '删除第 1 次').length).toBeGreaterThan(0);
    await press(filmed.root, '返回');
    expect(mockRouter.back).toHaveBeenCalled();
  });

  it('does not call a stopwatch time a record against filmed ones, nor an old result opened from the history', async () => {
    // sp-hand: 1.65 s on a stopwatch; the filmed sprints were 1.82 and 1.80 s.
    mockParams = { metric: 'sprint_10', session: 'sp-hand' };
    expect(texts((await render(<Result />)).root)).not.toContain('新纪录');

    mockParams = { metric: 'sprint_30', session: 'sprint-c', from: 'history' };
    expect(texts((await render(<Result />)).root)).not.toContain('新纪录');
  });

  it('rejects an impossible time', async () => {
    mockParams = { metric: 'sprint_10', session: 'sprint-b' };
    const entry = await render(<ManualEntry />);
    await type(entry.root, '10 m 冲刺（s）', '0.5');
    expect(texts(entry.root)).toContain('一般在');
    expect(pressable(entry.root, '保存这一次').props.disabled).toBe(true);
  });
});

describe('mobility', () => {
  it('records both sides and flags a 10% difference', async () => {
    mockParams = { test: 'mob_ankle' };
    const entry = await render(<MobilityEntry />);
    await type(entry.root, '踝背屈 · 膝触墙 · 左（cm）', '11.5');
    await type(entry.root, '踝背屈 · 膝触墙 · 右（cm）', '9.8');
    expect(texts(entry.root)).toContain('超过提醒线');
    await press(entry.root, '保存');
    expect(mockRouter.back).toHaveBeenCalled();

    const table = await render(<Mobility />);
    const t = texts(table.root);
    expect(t).toContain('11.5cm');
    expect(t).toContain('左右差 15%');
  });
});

describe('recovery and the training tab', () => {
  beforeAll(async () => {
    // A steady week of HRV and resting heart rate, and a plan that trains today (Monday).
    for (let i = 7; i >= 1; i--) await saveRecoveryDay(mockDb, 1, { date: addDays(today, -i), hrv: [62, 66, 70, 64, 68, 60, 65][7 - i], rhr: 52, sleep: 7.5, resp: null });
    await startPlan(mockDb, 1, { templateCode: 'jump-4-1', startDate: today, weekdays: [1, 3, 5] });
  });

  it('records today and reads fatigue from a low HRV', async () => {
    const r = await render(<Recovery />);
    await type(r.root, 'HRV (SDNN)（ms）', '48');
    await type(r.root, '静息心率（bpm）', '58');
    await type(r.root, '睡眠（h）', '6.5');
    await press(r.root, '保存');
    const t = texts(r.root);
    expect(t).toContain('疲劳');
    expect(t).toContain('HRV 48 ms，低于你 30 天基线');
    expect((await listSessionResults(mockDb, 1, 'rec_hrv')).at(-1)?.best).toBe(48);
  });

  it('cuts today’s session on the recovery signal without a CMJ test', async () => {
    const r = await render(<Train />);
    const t = texts(r.root);
    expect(t).toContain('疲劳信号');
    expect(t).toContain('HRV 48 ms');
    expect(t).toContain('已按疲劳信号减量');
    expect(t).toContain('杠铃后蹲：4 组 → 3 组');
  });

  it('suggests a deload week after three fatigued readings and inserts it', async () => {
    await saveRecoveryDay(mockDb, 1, { date: addDays(today, -1), hrv: 47, rhr: 58, sleep: 6, resp: null });
    await saveRecoveryDay(mockDb, 1, { date: addDays(today, -2), hrv: 49, rhr: 57, sleep: 6, resp: null });
    const r = await render(<Train />);
    expect(texts(r.root)).toContain('建议插入一周减量');
    // It moves every later week back and there is no taking it out again, so it asks first.
    const alert = jest.spyOn(Alert, 'alert');
    const answer = (text: string) => alert.mockImplementationOnce((_t, _m, buttons) => buttons?.find((b) => b.text === text)?.onPress?.());
    answer('取消');
    await press(r.root, '从今天开始减量周');
    expect((await getActivePlan(mockDb, 1))!.deloads).toEqual([]);
    answer('开始减量周');
    await press(r.root, '从今天开始减量周');
    expect((await getActivePlan(mockDb, 1))!.deloads).toEqual([today]);
    alert.mockRestore();
    const t = texts(r.root);
    expect(t).toContain('插入的减量周');
    expect(t).not.toContain('建议插入一周减量');
  });
});

describe('VBT', () => {
  it('logs sets, warns on velocity loss and estimates 1RM', async () => {
    mockParams = { lift: 'vbt_squat', session: 'vbt-a' };
    const r = await render(<VbtSession />);
    const speed = '平均速度（多次用空格隔开）（m/s）';
    await type(r.root, '重量（kg）', '60');
    await type(r.root, speed, '0.9');
    await press(r.root, '记一组');
    await type(r.root, '重量（kg）', '80');
    await type(r.root, speed, '0.7');
    await press(r.root, '记一组');
    // Two loads, both fast: a line, but no 1RM from it.
    expect(texts(r.root)).toContain('不估 1RM：至少要 3 个不同重量才估 1RM。');
    expect(texts(r.root)).not.toMatch(/估算 1RM \d/);

    // Copied from VBTgo, one speed per rep: logged at the fastest, with the rep count.
    await press(r.root, '照抄 VBTgo');
    await type(r.root, '重量（kg）', '100');
    await type(r.root, '每次的 Mean V（空格隔开）（m/s）', '0.5 0.47 0.44');
    expect(texts(r.root)).toContain('3 次，按最快一次 0.50 m/s 记这一组');
    await press(r.root, '记一组');
    await type(r.root, '每次的 Mean V（空格隔开）（m/s）', '0.38');
    await press(r.root, '记一组');
    const t = texts(r.root);
    expect(t).toContain('加速力量'); // 0.7 m/s
    expect(t).toContain('速度损失 24%，建议停组');
    expect(t).toMatch(/估算 1RM 1\d\d/);
    const sets = await listVbtSets(mockDb, 1, 'vbt_squat');
    expect(sets.map((s) => [s.load, s.v, s.reps])).toEqual([[60, 0.9, 3], [80, 0.7, 3], [100, 0.5, 3], [100, 0.38, 3]]);
  });

  it('warns when the reps of one set slow down by 20 % or more', async () => {
    mockParams = { lift: 'vbt_squat', session: 'vbt-loss' };
    const r = await render(<VbtSession />);
    await press(r.root, '照抄 VBTgo');
    await type(r.root, '重量（kg）', '120');
    // The only set at 120 kg, but its last rep is 25 % slower than its fastest.
    await type(r.root, '每次的 Mean V（空格隔开）（m/s）', '0.8 0.7 0.6');
    await press(r.root, '记一组');
    expect(texts(r.root)).toContain('速度损失 25%，建议停组');
  });

  it('suggests the squat weight in today’s workout from that 1RM', async () => {
    await addVbtSet(mockDb, 1, 'vbt-b', 'vbt_squat', { load: 60, v: 0.9, reps: 3, source: 'manual' });
    await addVbtSet(mockDb, 1, 'vbt-b', 'vbt_squat', { load: 80, v: 0.7, reps: 3, source: 'manual' });
    await addVbtSet(mockDb, 1, 'vbt-b', 'vbt_squat', { load: 100, v: 0.5, reps: 3, source: 'manual' });
    mockParams = { date: today };
    const r = await render(<WorkoutScreen />);
    // 1RM 120 kg. The deload week and today's low HRV bring the squat to 1 × 5 at RPE 5: 120 / (1 + 10/30) = 90 kg.
    // A poor day outside a strength block takes another 10 % off and keeps the bar speed: 80 kg at 1.5 − 0.01 × 80 = 0.70 m/s.
    const t = texts(r.root);
    expect(t).toContain('按 VBT 估算 1RM 120 kg，5 次 @ RPE 5 建议 90 kg，今天按状态减到 80 kg · 达标线 0.70 m/s');
    expect(t).toContain('今天状态差');
    const kg = r.root.findAll((n) => n.type === TextInput && n.props.accessibilityLabel === 'kg')[0];
    expect(kg.props.placeholder).toBe('80');
  });

  it('reads the warm-up and stops a set below the day’s line', async () => {
    for (const daysAgo of [9, 6, 3]) {
      const id = `warm-${daysAgo}`;
      await mockDb.runAsync("INSERT INTO test_session (id, athlete_id, metric_code, started_at) VALUES (?, 1, 'vbt_squat', ?)", id, new Date(2026, 9, 19 - daysAgo, 10).toISOString());
      await mockDb.runAsync('INSERT INTO trial (session_id, value, load_kg) VALUES (?, 0.9, 70)', id);
    }
    mockParams = { date: today };
    const r = await render(<WorkoutScreen />);
    await type(r.root, '热身重量', '70');
    await type(r.root, '热身速度', '0.75');
    await press(r.root, '记录');
    expect(texts(r.root)).toContain('热身 70 kg：0.75 m/s，是 30 天均值 0.90 的 83%（差）');

    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    await type(r.root, 'm/s', '0.62');
    await press(r.root, '杠铃后蹲 第 1 组');
    // Said on the exercise's own card, not in a pop-up that stops the athlete mid-session.
    expect(alert).not.toHaveBeenCalled();
    expect(texts(r.root)).toContain('今天到这里为止\n这组 0.62 m/s，低于今天的达标线 0.70 m/s。杠铃后蹲剩下的组今天不做了，硬练只会积累疲劳。');
    const plan = await mockDb.getFirstAsync<{ id: number }>('SELECT id FROM plan WHERE ended_at IS NULL');
    const w = (await getWorkout(mockDb, plan!.id, today))!;
    expect((await listSets(mockDb, w.id)).find((x) => x.exercise_code === 'back_squat')).toMatchObject({ load_kg: 80, mean_velocity: 0.62 });
    alert.mockRestore();
  });

  it('prefers a lifted 1RM over the velocity estimate, and flags an estimate far from it', async () => {
    mockParams = { lift: 'vbt_squat', session: 'vbt-c' };
    const v = await render(<VbtSession />);
    await type(v.root, '深蹲 1RM（kg）', '150');
    await press(v.root, '保存');
    // The latest profile still says 120 kg.
    expect(texts(v.root)).toContain('比你实测的 150 kg 低了 20%：多半是速度测慢了。训练计划仍按实测 1RM 推荐重量。');
    // On the local date it was saved.
    expect(texts(v.root)).toContain(`最近一次 150 kg（${today}）`);
    // Its history shows the 1RM alone, not a load it was lifted at.
    mockParams = { metric: 'squat_1rm' };
    const h = await render(<MetricHistory />);
    expect(texts(h.root)).toContain('150');
    expect(texts(h.root)).not.toContain('@ 0 kg');

    mockParams = { date: today };
    const r = await render(<WorkoutScreen />);
    // 150 / (1 + 10/30) = 112.5 kg.
    expect(texts(r.root)).toContain('按实测 1RM 150 kg，5 次 @ RPE 5 建议 112.5 kg');
  });
});

describe('Apple Health import', () => {
  const alerts: { title?: string | null; buttons?: AlertButton[] }[] = [];
  let answer = '同意并导入';
  beforeAll(() => {
    jest.spyOn(Alert, 'alert').mockImplementation((title, _message, buttons) => {
      alerts.push({ title, buttons });
      buttons?.find((b) => b.text === answer)?.onPress?.();
    });
  });
  beforeEach(() => {
    alerts.length = 0;
  });

  it('asks for consent first and imports nothing without it', async () => {
    mockClipboard = 'HRV: 71 毫秒\n静息心率: 50 次/分\n睡眠: 8小时6分钟';
    answer = '不同意';
    const r = await render(<Recovery />);
    await press(r.root, '从苹果健康导入');
    expect(alerts.map((a) => a.title)).toEqual(['读取健康数据']);
    expect(input(r.root, 'HRV (SDNN)（ms）').props.value).not.toBe('71');
    expect(mockKv.size).toBe(0);
  });

  it('fills the form from the clipboard once agreed, and saves the values as from Health', async () => {
    answer = '同意并导入';
    const r = await render(<Recovery />);
    await press(r.root, '从苹果健康导入');
    expect(input(r.root, 'HRV (SDNN)（ms）').props.value).toBe('71');
    expect(input(r.root, '静息心率（bpm）').props.value).toBe('50');
    expect(input(r.root, '睡眠（h）').props.value).toBe('8.1');
    expect(texts(r.root)).toContain('已从健康导入HRV、静息心率、睡眠，核对后点保存。');
    await type(r.root, '静息心率（bpm）', '51'); // typed over
    await press(r.root, '保存');
    const rows = await mockDb.getAllAsync<{ code: string; value: number; detail: string }>(
      `SELECT s.metric_code AS code, t.value, t.detail FROM test_session s JOIN trial t ON t.session_id = s.id WHERE s.id LIKE ?`,
      `day-1-%-${today}`,
    );
    const source = Object.fromEntries(rows.map((x) => [x.code, [x.value, JSON.parse(x.detail).source]]));
    expect(source).toMatchObject({ rec_hrv: [71, 'health'], rec_rhr: [51, 'manual'], rec_sleep: [8.1, 'health'] });
  });

  it('does not ask again, and points to the setup when the clipboard has no Health data', async () => {
    mockClipboard = 'hello';
    const r = await render(<Recovery />);
    await press(r.root, '从苹果健康导入');
    expect(alerts.map((a) => a.title)).toEqual(['剪贴板里没有健康数据']);
    answer = '查看设置方法';
    await press(r.root, '从苹果健康导入');
    expect(mockRouter.push).toHaveBeenCalledWith('/recovery/health');
  });

  it('shows the Shortcut setup and lets consent be withdrawn', async () => {
    const r = await render(<HealthImportGuide />);
    expect(texts(r.root)).toContain('你已同意导入健康数据。');
    await press(r.root, '撤回同意');
    expect(mockKv.size).toBe(0);
    expect(texts(r.root)).toContain('第一次导入时会先问你');
    await press(r.root, '复制示例试一下');
    expect(mockClipboard).toContain('HRV: 58');
  });
});

describe('the recovery form', () => {
  const save = (r: ReactTestRenderer) =>
    r.root.find((n) => typeof n.props.onPress === 'function' && n.findAllByType(Text).some((t) => ['保存', '已保存'].includes([t.props.children].flat().join(''))));

  it('has nothing to save until a value changes, then says it was saved', async () => {
    const r = await render(<Recovery />);
    expect(save(r).props.disabled).toBe(true);
    await type(r.root, '呼吸频率（次/分）', '14');
    expect(save(r).props.disabled).toBe(false);
    await act(async () => save(r).props.onPress());
    await act(async () => {});
    expect(texts(r.root)).toContain('已保存');
    expect(save(r).props.disabled).toBe(true);
  });

  it('asks before a save that empties the whole day, and keeps it when the answer is no', async () => {
    const before = (await listSessionResults(mockDb, 1, 'rec_hrv')).at(-1)?.best;
    expect(before).toBeDefined();
    const r = await render(<Recovery />);
    for (const label of ['HRV (SDNN)（ms）', '静息心率（bpm）', '睡眠（h）', '呼吸频率（次/分）']) await type(r.root, label, '');
    const alert = jest.spyOn(Alert, 'alert').mockImplementationOnce((_t, _m, buttons) => buttons?.find((b) => b.style === 'cancel')?.onPress?.());
    await act(async () => save(r).props.onPress());
    await act(async () => {});
    expect(alert).toHaveBeenCalledWith(expect.stringContaining('清空'), expect.any(String), expect.any(Array));
    expect((await listSessionResults(mockDb, 1, 'rec_hrv')).at(-1)?.best).toBe(before);
    alert.mockRestore();
  });

  it('asks before switching day with values not saved', async () => {
    const r = await render(<Recovery />);
    await type(r.root, '睡眠（h）', '9');
    const alert = jest.spyOn(Alert, 'alert').mockImplementationOnce((_t, _m, buttons) => buttons?.find((b) => b.style === 'cancel')?.onPress?.());
    await press(r.root, '昨天');
    expect(alert).toHaveBeenCalledWith('还没保存', expect.any(String), expect.any(Array));
    expect(input(r.root, '睡眠（h）').props.value).toBe('9');
    alert.mockRestore();
  });
});
