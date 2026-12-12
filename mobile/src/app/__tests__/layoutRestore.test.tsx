// Verifies that cloud restore and language switches refresh screen state without unmounting the native Stack
// (unmounting RNSScreenStack while a pushed screen / keyboard is active crashes Android FragmentManager).
import { useEffect, type ReactNode } from 'react';
import { act, create } from 'react-test-renderer';
import { AppState, Keyboard } from 'react-native';

import { restoreBackup, exportBackup } from '@/db/backup';
import { migrate } from '@/db/migrations';
import { createAthlete } from '@/db/repo';
import { openMemoryDb } from '@/db/testing/memoryDb';
import { setLang } from '@/i18n';
import { useAthlete } from '@/state/athlete';
import { useLang } from '@/state/lang';
import { useSync } from '@/state/sync';

let mockDb = openMemoryDb();

jest.mock('expo-font', () => ({ useFonts: () => [true] }));
jest.mock('expo-splash-screen', () => ({
  preventAutoHideAsync: jest.fn(async () => true),
  hideAsync: jest.fn(async () => true),
}));
jest.mock('expo-status-bar', () => ({ StatusBar: () => null }));
jest.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'zh-Hans-CN' }] }));

const mockKv = new Map<string, string>();
jest.mock('expo-sqlite/kv-store', () => ({
  __esModule: true,
  default: {
    getItemSync: (k: string) => mockKv.get(k) ?? null,
    getItem: async (k: string) => mockKv.get(k) ?? null,
    setItemSync: (k: string, v: string) => void mockKv.set(k, v),
    setItem: async (k: string, v: string) => void mockKv.set(k, v),
    removeItemSync: (k: string) => mockKv.delete(k),
    removeItem: async (k: string) => void mockKv.delete(k),
  },
}));

jest.mock('expo-sqlite', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const React = require('react');
  return {
    SQLiteProvider: ({ children }: { children: ReactNode }) => React.createElement(React.Fragment, null, children),
    useSQLiteContext: () => mockDb,
  };
});

jest.mock('@/sync/client', () => ({
  isCloudConfigured: () => false,
  hasStoredSession: async () => false,
  markStoredSession: async () => {},
  getClient: async () => null,
  authProblem: (m: string) => m,
}));

const mockCounts = { stackMounts: 0, stackUnmounts: 0, screenMounts: 0 };
const mockProbe: {
  sync: ReturnType<typeof useSync> | null;
  lang: ReturnType<typeof useLang> | null;
  athleteNames: string[];
} = { sync: null, lang: null, athleteNames: [] };

function MockActiveScreen() {
  const sync = useSync();
  const lang = useLang();
  const { athletes } = useAthlete();
  useEffect(() => {
    mockCounts.screenMounts += 1;
  }, []);
  useEffect(() => {
    mockProbe.sync = sync;
    mockProbe.lang = lang;
    mockProbe.athleteNames = athletes.map((a) => a.name);
  });
  return null;
}

jest.mock('expo-router', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const React = require('react');
  function MockStack({
    screenLayout,
  }: {
    children?: ReactNode;
    screenLayout?: (args: { route: { name: string }; children: ReactNode }) => ReactNode;
  }) {
    React.useEffect(() => {
      mockCounts.stackMounts += 1;
      return () => {
        mockCounts.stackUnmounts += 1;
      };
    }, []);
    const scene = React.createElement(MockActiveScreen);
    return screenLayout ? screenLayout({ route: { name: 'backup' }, children: scene }) : scene;
  }
  function MockStackScreen() {
    return null;
  }
  MockStack.Screen = MockStackScreen;
  return {
    DefaultTheme: { colors: {} },
    ThemeProvider: ({ children }: { children: ReactNode }) => React.createElement(React.Fragment, null, children),
    Stack: MockStack,
  };
});

// Import after mocks so RootLayout binds to the mocked expo-router Stack and SQLiteProvider.
// eslint-disable-next-line import/first
import RootLayout from '../_layout';

beforeEach(async () => {
  mockCounts.stackMounts = 0;
  mockCounts.stackUnmounts = 0;
  mockCounts.screenMounts = 0;
  mockProbe.sync = null;
  mockProbe.lang = null;
  mockProbe.athleteNames = [];
  mockKv.clear();
  setLang('zh');
  jest.spyOn(AppState, 'addEventListener').mockReturnValue({ remove: () => {} } as ReturnType<typeof AppState.addEventListener>);
  jest.spyOn(Keyboard, 'dismiss').mockImplementation(() => {});
  mockDb = openMemoryDb();
  await migrate(mockDb);
});

afterEach(() => {
  setLang('zh');
  jest.restoreAllMocks();
});

it('keeps the native Stack mounted across cloud data restore and language switches while remounting screen content', async () => {
  await act(async () => {
    create(<RootLayout />);
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 10));
  });

  expect(mockCounts.stackMounts).toBe(1);
  expect(mockCounts.stackUnmounts).toBe(0);
  expect(mockCounts.screenMounts).toBe(1);
  expect(mockProbe.athleteNames).toEqual(['我自己']);

  // Simulate cloud download replacing the local SQLite database while user is on /backup.
  const cloudDb = openMemoryDb();
  await migrate(cloudDb);
  await createAthlete(cloudDb, '队友');
  const backup = await exportBackup(cloudDb);
  await restoreBackup(mockDb, backup);

  await act(async () => {
    await mockProbe.sync!.dataReplaced();
    await new Promise((r) => setTimeout(r, 10));
  });

  // Native Stack must NOT have been torn down and recreated, yet screen remounted and AthleteProvider reloaded.
  expect(mockCounts.stackUnmounts).toBe(0);
  expect(mockCounts.stackMounts).toBe(1);
  expect(mockCounts.screenMounts).toBe(2);
  expect(mockProbe.athleteNames).toEqual(['我自己', '队友']);
  expect(Keyboard.dismiss).toHaveBeenCalled();

  // Switching language also keeps the native Stack mounted while remounting the screen.
  await act(async () => {
    mockProbe.lang!.choose('en');
  });
  expect(mockCounts.stackUnmounts).toBe(0);
  expect(mockCounts.stackMounts).toBe(1);
  expect(mockCounts.screenMounts).toBe(3);
  const splash = jest.requireMock('expo-splash-screen') as { preventAutoHideAsync: jest.Mock; hideAsync: jest.Mock };
  expect(splash.preventAutoHideAsync).toHaveBeenCalledTimes(1);
  expect(splash.hideAsync).toHaveBeenCalled();
});
