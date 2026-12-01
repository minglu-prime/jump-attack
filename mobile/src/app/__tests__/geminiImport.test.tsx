// Drives Gemini screenshot import across Settings (/gemini), Recovery (/recovery), and VBT (/vbt/[lift]) against a real memory DB.
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { Alert, Text, TextInput, type AlertButton } from 'react-native';

import { migrate } from '@/db/migrations';
import { openMemoryDb } from '@/db/testing/memoryDb';
import { listVbtSets } from '@/db/vbt';
import { toISODate } from '@/domain/dates';

import GeminiSettings from '../gemini';
import Me from '../(tabs)/me';
import Recovery from '../recovery/index';
import VbtSession from '../vbt/[lift]';

const mockDb = openMemoryDb();
const mockRouter = { push: jest.fn(), back: jest.fn(), replace: jest.fn(), navigate: jest.fn() };
let mockParams: Record<string, string> = {};

jest.mock('expo-sqlite', () => ({ useSQLiteContext: () => mockDb }));
const mockAthlete = {
  athletes: [{ id: 1, name: '我自己' }],
  current: { id: 1, name: '我自己' },
  select: jest.fn(),
  reload: jest.fn(),
};
jest.mock('@/state/athlete', () => ({ useAthlete: () => mockAthlete }));
jest.mock('@/state/lang', () => ({ useLang: () => ({ choice: 'system', choose: jest.fn() }) }));
jest.mock('expo-haptics', () => ({ selectionAsync: jest.fn() }));
jest.mock('expo-clipboard', () => ({ getStringAsync: async () => '', setStringAsync: async () => {} }));

const mockKv = new Map<string, string>();
jest.mock('expo-sqlite/kv-store', () => ({
  __esModule: true,
  default: {
    getItem: async (k: string) => mockKv.get(k) ?? null,
    setItem: async (k: string, v: string) => void mockKv.set(k, v),
    removeItem: async (k: string) => void mockKv.delete(k),
  },
}));

let mockPickResult: {
  canceled: boolean;
  assets: { uri: string; base64?: string | null; mimeType?: string }[] | null;
} = { canceled: true, assets: null };
jest.mock('expo-image-picker', () => ({
  launchImageLibraryAsync: jest.fn(async () => mockPickResult),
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
  return root.find(
    (n) =>
      typeof n.props.onPress === 'function' &&
      (n.props.accessibilityLabel === label || n.findAllByType(Text).some((t) => [t.props.children].flat().includes(label))),
  );
}

function input(root: ReactTestInstance, label: string): ReactTestInstance {
  return root.findAll((n) => n.type === TextInput && n.props.accessibilityLabel === label)[0];
}

async function press(root: ReactTestInstance, label: string) {
  await act(async () => pressable(root, label).props.onPress());
  await act(async () => {});
}

async function render(el: React.ReactElement): Promise<ReactTestRenderer> {
  let r!: ReactTestRenderer;
  await act(async () => {
    r = create(el);
  });
  await act(async () => {});
  return r;
}

const VALID_KEY = 'AIzaSyTestKey1234567890abcdefghijklmno';
const originalFetch = global.fetch;
const mockFetch = jest.fn();

beforeAll(async () => {
  await migrate(mockDb);
  global.fetch = mockFetch as unknown as typeof fetch;
});

afterAll(() => {
  global.fetch = originalFetch;
});

beforeEach(() => {
  mockFetch.mockReset();
  for (const f of Object.values(mockRouter)) f.mockClear();
  mockPickResult = { canceled: true, assets: null };
});

describe('Gemini settings (/gemini) & Me entry', () => {
  it('navigates from Me to /gemini and saves or clears the API key locally', async () => {
    const me = await render(<Me />);
    await press(me.root, 'AI 截图识读');
    expect(mockRouter.push).toHaveBeenCalledWith('/gemini');

    const settings = await render(<GeminiSettings />);
    expect(texts(settings.root)).toContain('还没配置 API Key');

    await act(async () => input(settings.root, 'Gemini API Key').props.onChangeText('bad'));
    expect(texts(settings.root)).toContain('API Key');

    await act(async () => input(settings.root, 'Gemini API Key').props.onChangeText(VALID_KEY));
    await press(settings.root, '保存 Key');
    expect(texts(settings.root)).toContain('已保存');
    expect([...mockKv.values()]).toContain(VALID_KEY);
  });
});

describe('Recovery screenshot import', () => {
  const alerts: { title?: string | null; message?: string | null; buttons?: AlertButton[] }[] = [];
  let answer = '同意并识别';

  beforeEach(() => {
    alerts.length = 0;
    jest.spyOn(Alert, 'alert').mockImplementation((title, message, buttons) => {
      alerts.push({ title, message, buttons });
      buttons?.find((b) => b.text === answer)?.onPress?.();
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('guides to /gemini when no API key is configured', async () => {
    mockKv.clear();
    answer = '去设置';
    const r = await render(<Recovery />);
    await press(r.root, '从截图识读');
    expect(alerts[0]?.title).toBe('先填 Gemini API Key');
    expect(mockRouter.push).toHaveBeenCalledWith('/gemini');
  });

  it('asks privacy consent once, sends stateless request, fills form for review, and records source as screenshot', async () => {
    mockKv.clear();
    const settings = await render(<GeminiSettings />);
    await act(async () => input(settings.root, 'Gemini API Key').props.onChangeText(VALID_KEY));
    await press(settings.root, '保存 Key');

    mockPickResult = {
      canceled: false,
      assets: [{ uri: 'file:///shot.png', base64: 'c2hvdA==', mimeType: 'image/png' }],
    };
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        status: 'completed',
        steps: [
          {
            type: 'model_output',
            content: [{ type: 'text', text: '{"hrv_ms":68,"rhr_bpm":49,"sleep_hours":7.8,"resp_rpm":14.2}' }],
          },
        ],
      }),
    });

    answer = '同意并识别';
    const r = await render(<Recovery />);
    await press(r.root, '从截图识读');

    expect(alerts.map((a) => a.title)).toEqual(['发送截图识读']);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe('https://generativelanguage.googleapis.com/v1/interactions');
    expect(init.headers['x-goog-api-key']).toBe(VALID_KEY);
    expect(JSON.parse(init.body)).toMatchObject({ model: 'gemini-4-hydrogen', store: false });

    expect(input(r.root, 'HRV (SDNN)（ms）').props.value).toBe('68');
    expect(input(r.root, '静息心率（bpm）').props.value).toBe('49');
    expect(input(r.root, '睡眠（h）').props.value).toBe('7.8');
    expect(input(r.root, '呼吸频率（次/分）').props.value).toBe('14.2');
    expect(texts(r.root)).toContain('核对后点保存');

    await press(r.root, '保存');
    const rows = await mockDb.getAllAsync<{ code: string; value: number; detail: string }>(
      `SELECT s.metric_code AS code, t.value, t.detail FROM test_session s JOIN trial t ON t.session_id = s.id WHERE s.id LIKE ?`,
      `day-1-%-${today}`,
    );
    const saved = Object.fromEntries(rows.map((x) => [x.code, [x.value, JSON.parse(x.detail).source]]));
    expect(saved).toMatchObject({
      rec_hrv: [68, 'screenshot'],
      rec_rhr: [49, 'screenshot'],
      rec_sleep: [7.8, 'screenshot'],
      rec_resp: [14.2, 'screenshot'],
    });
  });

  it('shows a clear alert when the Gemini API request fails', async () => {
    mockPickResult = {
      canceled: false,
      assets: [{ uri: 'file:///shot.png', base64: 'c2hvdA==', mimeType: 'image/png' }],
    };
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 400,
      json: async () => ({ error: { message: 'API key not valid.' } }),
    });

    const r = await render(<Recovery />);
    await press(r.root, '从截图识读');
    expect(alerts.at(-1)?.title).toBe('识读失败');
    expect(alerts.at(-1)?.message).toContain('API key not valid.');
  });
});

describe('VBT screenshot import', () => {
  it('prefills load, reps, and rep velocities from a VBT screenshot and saves source as screenshot', async () => {
    mockParams = { lift: 'vbt_squat', session: 'vbt-shot-1' };
    mockPickResult = {
      canceled: false,
      assets: [{ uri: 'file:///vbt.jpg', base64: 'dmJ0', mimeType: 'image/jpeg' }],
    };
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        status: 'completed',
        steps: [
          {
            type: 'model_output',
            content: [{ type: 'text', text: '{"load_kg":115,"reps":3,"rep_velocities":[0.63,0.6,0.56]}' }],
          },
        ],
      }),
    });

    const r = await render(<VbtSession />);
    await press(r.root, '从截图识读');

    expect(input(r.root, '重量（kg）').props.value).toBe('115');
    expect(input(r.root, '平均速度（多次用空格隔开）（m/s）').props.value).toBe('0.63 0.6 0.56');
    expect(texts(r.root)).toContain('核对后点「记一组」');

    await press(r.root, '记一组');
    const sets = await listVbtSets(mockDb, 1, 'vbt_squat');
    expect(sets).toMatchObject([{ session_id: 'vbt-shot-1', load: 115, v: 0.63, reps: 3, repV: [0.63, 0.6, 0.56] }]);
    const detail = await mockDb.getFirstAsync<{ detail: string }>('SELECT detail FROM trial WHERE session_id = ?', 'vbt-shot-1');
    expect(JSON.parse(detail!.detail)).toMatchObject({ source: 'screenshot' });
  });
});
