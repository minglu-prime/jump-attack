import { type ReactNode } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { AppState } from 'react-native';

import { migrate } from '@/db/migrations';
import { openMemoryDb } from '@/db/testing/memoryDb';
import { setLang } from '@/i18n';

let mockDb = openMemoryDb();
let mockFontState: [boolean, Error | null] = [true, null];

jest.mock('expo-font', () => ({ useFonts: () => mockFontState }));
jest.mock('expo-splash-screen', () => ({
  preventAutoHideAsync: jest.fn(async () => true),
  hideAsync: jest.fn(async () => true),
}));
jest.mock('expo-status-bar', () => ({ StatusBar: () => null }));
jest.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'zh-Hans-CN' }] }));
jest.mock('expo-sqlite/kv-store', () => ({
  __esModule: true,
  default: {
    getItemSync: () => null,
    getItem: async () => null,
    setItemSync: () => {},
    setItem: async () => {},
    removeItemSync: () => {},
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
jest.mock('expo-router', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const React = require('react');
  const { Text } = require('react-native');
  function MockStack() {
    return React.createElement(Text, null, 'READY');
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

// eslint-disable-next-line import/first
import RootLayout from '../_layout';
// eslint-disable-next-line import/first
import { AthleteProvider, useAthlete } from '@/state/athlete';

beforeEach(async () => {
  mockFontState = [true, null];
  setLang('zh');
  jest.spyOn(AppState, 'addEventListener').mockReturnValue({ remove: () => {} } as ReturnType<typeof AppState.addEventListener>);
  mockDb = openMemoryDb();
  await migrate(mockDb);
});

afterEach(() => {
  jest.restoreAllMocks();
});

it('renders the app with fallback fonts when useFonts fails instead of hanging on null forever', async () => {
  mockFontState = [false, new Error('Failed to load custom font')];
  let r!: ReactTestRenderer;
  await act(async () => {
    r = create(<RootLayout />);
  });
  expect(r.toJSON()).not.toBeNull();
});

it('creates the default athlete if the athlete table is empty and surfaces DB errors instead of spinning forever', async () => {
  await mockDb.runAsync('DELETE FROM athlete');
  let seen: ReturnType<typeof useAthlete> | null = null;
  function Probe() {
    seen = useAthlete();
    return null;
  }
  await act(async () => {
    create(
      <AthleteProvider>
        <Probe />
      </AthleteProvider>,
    );
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 10));
  });
  expect(seen!.current?.name).toBe('我自己');
  expect(seen!.error).toBeNull();

  // Now simulate a DB read failure.
  const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  const brokenDb = {
    getAllAsync: async () => {
      throw new Error('sqlite read failed');
    },
  };
  mockDb = brokenDb as unknown as typeof mockDb;
  await act(async () => {
    create(
      <AthleteProvider>
        <Probe />
      </AthleteProvider>,
    );
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 10));
  });
  expect(seen!.error).toBe('sqlite read failed');
  errSpy.mockRestore();
});
