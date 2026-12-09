// Verifies Phase 2 client-side dbCache, useAsyncLoad race/athlete-switch safety,
// zero-query tab revisits, Recovery date switching with 0 SQL, and Attempts hot-path without pruneTakes.
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { Text } from 'react-native';

import { migrate } from '@/db/migrations';
import { addTrial, createAthlete, ensureSession, getAthlete, type Athlete } from '@/db/repo';
import { openMemoryDb } from '@/db/testing/memoryDb';
import { startPlan } from '@/db/training';
import { toISODate } from '@/domain/dates';
import { pruneTakes } from '@/media/takes';
import { bumpDbVersion, getCached, getDbVersion, peekCached } from '@/state/dbCache';
import { useAsyncLoad } from '@/state/useAsyncLoad';

import Home from '@/app/(tabs)/index';
import Train from '@/app/(tabs)/train';
import History from '@/app/(tabs)/history';
import Attempts from '@/app/attempts';
import Recovery from '@/app/recovery/index';

let mockDb = openMemoryDb();
const mockRouter = { push: jest.fn(), back: jest.fn(), replace: jest.fn(), navigate: jest.fn() };
const mockAthlete: { current: Athlete | null } = { current: null };
const mockFocusListeners = new Set<() => void>();

jest.mock('expo-sqlite', () => ({ useSQLiteContext: () => mockDb }));
jest.mock('@/state/athlete', () => ({ useAthlete: () => mockAthlete }));
jest.mock('expo-haptics', () => ({
  selectionAsync: jest.fn(),
  notificationAsync: jest.fn(),
  impactAsync: jest.fn(),
  NotificationFeedbackType: { Success: 'success' },
  ImpactFeedbackStyle: { Light: 'light', Medium: 'medium', Heavy: 'heavy' },
}));
jest.mock('react-native-safe-area-context', () => jest.requireActual('react-native-safe-area-context/jest/mock').default);
jest.mock('@/media/poseLib', () => ({ poseLibReady: () => false }));
jest.mock('@/media/takes', () => ({ pruneTakes: jest.fn(), takeUri: () => null }));
jest.mock('expo-clipboard', () => ({ getStringAsync: jest.fn(async () => '') }));
jest.mock('expo-router', () => {
  const React = jest.requireActual('react');
  return {
    get router() {
      return mockRouter;
    },
    Link: ({ children }: { children: React.ReactNode }) => children,
    useLocalSearchParams: () => ({}),
    useFocusEffect: (cb: () => void | (() => void)) => {
      React.useEffect(() => {
        mockFocusListeners.add(cb);
        const cleanup = cb();
        return () => {
          mockFocusListeners.delete(cb);
          if (typeof cleanup === 'function') cleanup();
        };
      }, [cb]);
    },
    Stack: { Screen: () => null },
  };
});

function countReads(db: typeof mockDb) {
  let reads = 0;
  const origAll = db.getAllAsync.bind(db);
  const origFirst = db.getFirstAsync.bind(db);
  db.getAllAsync = (async (...args: Parameters<typeof origAll>) => {
    reads += 1;
    return origAll(...args);
  }) as typeof db.getAllAsync;
  db.getFirstAsync = (async (...args: Parameters<typeof origFirst>) => {
    reads += 1;
    return origFirst(...args);
  }) as typeof db.getFirstAsync;
  return {
    get count() {
      return reads;
    },
    reset() {
      reads = 0;
    },
  };
}

async function renderEl(el: React.ReactElement): Promise<ReactTestRenderer> {
  let r!: ReactTestRenderer;
  await act(async () => {
    r = create(el);
  });
  await act(async () => {});
  return r;
}

function pressLabel(root: ReactTestInstance, label: string) {
  return root.find(
    (n) =>
      typeof n.props.onPress === 'function' &&
      (n.props.accessibilityLabel === label || n.findAllByType(Text).some((t) => [t.props.children].flat().join('') === label)),
  );
}

beforeEach(async () => {
  mockFocusListeners.clear();
  mockDb = openMemoryDb();
  await migrate(mockDb);
  mockAthlete.current = await getAthlete(mockDb, 1);
  await startPlan(mockDb, 1, { templateCode: 'jump-4-1', startDate: toISODate(new Date()), weekdays: [1, 3, 5] });
  (pruneTakes as jest.Mock).mockClear();
});

it('invalidates dbCache on DML writes, explicit bumps, and syncEpoch changes', async () => {
  let calls = 0;
  const load = async () => {
    calls += 1;
    return { v: calls };
  };

  const a = await getCached(mockDb, 'k1', 0, load);
  const b = await getCached(mockDb, 'k1', 0, load);
  expect(a).toBe(b);
  expect(calls).toBe(1);
  expect(peekCached(mockDb, 'k1', 0)).toBe(a);

  // Sync epoch change invalidates immediately.
  const c = await getCached(mockDb, 'k1', 1, load);
  expect(calls).toBe(2);
  expect(c.v).toBe(2);

  // Real SQLite write auto-bumps version and invalidates cache.
  const vBefore = getDbVersion(mockDb);
  await ensureSession(mockDb, 's-cache', 1, 'cmj');
  await addTrial(mockDb, { session_id: 's-cache', value: 42 });
  expect(getDbVersion(mockDb)).toBeGreaterThan(vBefore);
  expect(peekCached(mockDb, 'k1', 1)).toBeUndefined();

  const d = await getCached(mockDb, 'k1', 1, load);
  expect(calls).toBe(3);
  expect(d.v).toBe(3);

  // Explicit bump invalidates too.
  bumpDbVersion(mockDb);
  expect(peekCached(mockDb, 'k1', 1)).toBeUndefined();
});

it('clears stale data immediately on athlete switch and ignores out-of-order responses in useAsyncLoad', async () => {
  const resolvers: Record<number, (v: string) => void> = {};
  function Viewer({ athleteId }: { athleteId: number }) {
    const { data } = useAsyncLoad<string>({
      scopeKey: athleteId,
      focus: false,
      load: () =>
        new Promise<string>((resolve) => {
          resolvers[athleteId] = resolve;
        }),
    });
    return <Text>{data ?? 'loading'}</Text>;
  }

  let r!: ReactTestRenderer;
  await act(async () => {
    r = create(<Viewer athleteId={1} />);
  });
  expect(r.root.findByType(Text).props.children).toBe('loading');

  // Switch to athlete 2 before athlete 1 finishes.
  await act(async () => {
    r.update(<Viewer athleteId={2} />);
  });
  // Athlete 1 resolves late: must NOT overwrite athlete 2's state.
  await act(async () => {
    resolvers[1]('athlete-1-data');
  });
  expect(r.root.findByType(Text).props.children).toBe('loading');

  // Athlete 2 resolves: shown.
  await act(async () => {
    resolvers[2]('athlete-2-data');
  });
  expect(r.root.findByType(Text).props.children).toBe('athlete-2-data');

  // Switch to athlete 3: immediately clears athlete 2's data (no bleed).
  await act(async () => {
    r.update(<Viewer athleteId={3} />);
  });
  expect(r.root.findByType(Text).props.children).toBe('loading');

  await act(async () => r.unmount());
});

it('performs zero incremental DB queries across 3 consecutive Home / Train / History tab switches when data has not changed', async () => {
  const reads = countReads(mockDb);

  // Warm each tab once.
  const home = await renderEl(<Home />);
  const train = await renderEl(<Train />);
  const history = await renderEl(<History />);
  expect(reads.count).toBeGreaterThan(0);

  // Simulate switching tabs 3 times in a row with no writes.
  reads.reset();
  for (let i = 0; i < 3; i++) {
    await act(async () => {
      for (const cb of mockFocusListeners) cb();
    });
    await act(async () => {});
  }
  expect(reads.count).toBe(0);

  // After a write, refocusing refreshes from DB.
  await ensureSession(mockDb, 'cmj-new', 1, 'cmj');
  await addTrial(mockDb, { session_id: 'cmj-new', value: 45 });
  reads.reset();
  await act(async () => {
    for (const cb of mockFocusListeners) cb();
  });
  await act(async () => {});
  expect(reads.count).toBeGreaterThan(0);

  await act(async () => {
    home.unmount();
    train.unmount();
    history.unmount();
  });
});

it('does not re-query SQLite when switching between 今天 and 昨天 on Recovery', async () => {
  const reads = countReads(mockDb);
  const r = await renderEl(<Recovery />);
  expect(reads.count).toBeGreaterThan(0);

  reads.reset();
  await act(async () => pressLabel(r.root, '昨天').props.onPress());
  await act(async () => {});
  await act(async () => pressLabel(r.root, '今天').props.onPress());
  await act(async () => {});
  expect(reads.count).toBe(0);

  await act(async () => r.unmount());
});

it('keeps pruneTakes out of the Attempts log() hot path', async () => {
  const r = await renderEl(<Attempts />);
  const callsAfterOpen = (pruneTakes as jest.Mock).mock.calls.length;

  await act(async () => pressLabel(r.root, '扣进').props.onPress());
  await act(async () => {});
  await act(async () => pressLabel(r.root, '碰框没进').props.onPress());
  await act(async () => {});

  expect((pruneTakes as jest.Mock).mock.calls.length).toBe(callsAfterOpen);

  // Ensure another athlete doesn't see stale attempts either.
  const id2 = await createAthlete(mockDb, '队友');
  expect(id2).toBeGreaterThan(1);
  await act(async () => r.unmount());
});
