// AthleteProvider loads athletes and remembers the last picked one; DB and storage errors are logged rather than swallowed.
import { useEffect } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import { migrate } from '@/db/migrations';
import * as repo from '@/db/repo';
import { openMemoryDb } from '@/db/testing/memoryDb';
import { AthleteProvider, useAthlete } from '@/state/athlete';

let mockDb = openMemoryDb();
jest.mock('expo-sqlite', () => ({ useSQLiteContext: () => mockDb }));

const mockStorage = {
  getItem: jest.fn<Promise<string | null>, [string]>(async () => null),
  setItem: jest.fn<Promise<void>, [string, string]>(async () => {}),
};
jest.mock('expo-sqlite/kv-store', () => ({
  __esModule: true,
  default: {
    getItem: (k: string) => mockStorage.getItem(k),
    setItem: (k: string, v: string) => mockStorage.setItem(k, v),
  },
}));

const seen = jest.fn<void, [ReturnType<typeof useAthlete>]>();
const latest = () => seen.mock.lastCall?.[0] ?? null;

function Probe({ onChange }: { onChange: (v: ReturnType<typeof useAthlete>) => void }) {
  const value = useAthlete();
  useEffect(() => {
    onChange(value);
  }, [value, onChange]);
  return null;
}

let renderer: ReactTestRenderer | null = null;
async function mount(): Promise<ReactTestRenderer> {
  let r!: ReactTestRenderer;
  await act(async () => {
    r = create(
      <AthleteProvider>
        <Probe onChange={seen} />
      </AthleteProvider>,
    );
  });
  renderer = r;
  await act(async () => {});
  return r;
}

beforeEach(async () => {
  mockDb = openMemoryDb();
  await migrate(mockDb);
  seen.mockClear();
  mockStorage.getItem.mockReset().mockResolvedValue(null);
  mockStorage.setItem.mockReset().mockResolvedValue(undefined);
});

afterEach(async () => {
  await act(async () => renderer?.unmount());
  renderer = null;
  jest.restoreAllMocks();
});

it('loads athletes, restores the last picked one, and saves selections', async () => {
  const teammateId = await repo.createAthlete(mockDb, '队友');
  mockStorage.getItem.mockResolvedValueOnce(String(teammateId));

  await mount();
  expect(latest()?.athletes.map((a) => a.name)).toEqual(['我自己', '队友']);
  expect(latest()?.current?.id).toBe(teammateId);

  await act(async () => latest()?.select(1));
  await act(async () => {});
  expect(latest()?.current?.id).toBe(1);
  expect(mockStorage.setItem).toHaveBeenCalledWith('current-athlete', '1');
});

it('logs an error instead of leaving an unhandled rejection when loading athletes fails', async () => {
  const err = new Error('disk I/O error');
  const log = jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(repo, 'listAthletes').mockRejectedValueOnce(err);

  await mount();
  expect(latest()?.athletes).toEqual([]);
  expect(latest()?.current).toBeNull();
  expect(log).toHaveBeenCalledWith(expect.any(String), err);
});

it('logs an error and falls back to the first athlete when reading the last picked athlete fails', async () => {
  const err = new Error('kv read failed');
  const log = jest.spyOn(console, 'error').mockImplementation(() => {});
  mockStorage.getItem.mockRejectedValueOnce(err);

  await mount();
  expect(latest()?.current?.name).toBe('我自己');
  expect(log).toHaveBeenCalledWith(expect.any(String), err);
});

it('logs an error while still switching in memory when saving the picked athlete fails', async () => {
  const teammateId = await repo.createAthlete(mockDb, '队友');
  const err = new Error('kv write failed');
  const log = jest.spyOn(console, 'error').mockImplementation(() => {});
  mockStorage.setItem.mockRejectedValueOnce(err);

  await mount();
  await act(async () => latest()?.select(teammateId));
  await act(async () => {});
  expect(latest()?.current?.id).toBe(teammateId);
  expect(log).toHaveBeenCalledWith(expect.any(String), err);
});
