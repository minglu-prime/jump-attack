// The web database can be open in one tab at a time, so a second tab waits for its turn instead of failing to open.
import { Platform } from 'react-native';
import { act, create } from 'react-test-renderer';

import { holdDatabase, useDatabaseTurn } from '../databaseTurn';

type Granted = (lock: { name: string } | null) => unknown;

function locks(free: boolean) {
  const queued: Granted[] = [];
  const request = jest.fn((_name: string, a: { ifAvailable?: boolean } | Granted, b?: Granted) => {
    const [options, granted] = b ? [a as { ifAvailable?: boolean }, b] : [{}, a as Granted];
    if (options.ifAvailable) return Promise.resolve(granted(free ? { name: _name } : null));
    queued.push(granted);
    return new Promise(() => {});
  });
  return { manager: { request } as unknown as LockManager, request, queued };
}

const settled = async (p: Promise<unknown>) => {
  let done = false;
  p.then(() => (done = true));
  await new Promise((r) => setTimeout(r, 0));
  return done;
};

it('opens straight away when no other tab has the database', async () => {
  const { manager } = locks(true);
  const onWait = jest.fn();
  expect(await settled(holdDatabase(manager, onWait))).toBe(true);
  expect(onWait).not.toHaveBeenCalled();
});

it('waits while another tab has it, and opens by itself once that tab lets go', async () => {
  const { manager, queued } = locks(false);
  const onWait = jest.fn();
  const turn = holdDatabase(manager, onWait);
  expect(await settled(turn)).toBe(false);
  expect(onWait).toHaveBeenCalledTimes(1);

  queued[0]({ name: 'jump-attack-db' });
  expect(await settled(turn)).toBe(true);
});

it('keeps the database for as long as the page is open', async () => {
  const { manager, request } = locks(true);
  await holdDatabase(manager, jest.fn());
  const granted = request.mock.calls[0][2] as Granted;
  // What the lock callback returns is how long the lock is held: a promise that never settles holds it until the page goes.
  expect(await settled(Promise.resolve(granted({ name: 'jump-attack-db' })))).toBe(false);
});

it('opens without waiting in a browser with no lock manager', async () => {
  expect(await settled(holdDatabase(undefined, jest.fn()))).toBe(true);
});


describe('useDatabaseTurn', () => {
  it('on the phone, lets the database open at once and leaves the start-up to the app', () => {
    const whenMine = jest.fn();
    let turn = '';
    function Probe() {
      turn = useDatabaseTurn(whenMine);
      return null;
    }
    act(() => {
      create(<Probe />);
    });
    expect(turn).toBe('mine');
    expect(whenMine).not.toHaveBeenCalled();
  });

  describe('on web in restricted browsers (no white-screen hang)', () => {
    const origOS = Platform.OS;
    const origWorker = (globalThis as Record<string, unknown>).Worker;
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    const origLocksDesc = Object.getOwnPropertyDescriptor(globalThis.navigator ?? {}, 'locks');
    const origLocalStorage = (globalThis as Record<string, unknown>).localStorage;
    const store = new Map<string, string>();
    const fakeStorage = {
      getItem: jest.fn((k: string) => store.get(k) ?? null),
      setItem: jest.fn((k: string, v: string) => void store.set(k, v)),
      removeItem: jest.fn((k: string) => void store.delete(k)),
    };

    beforeEach(() => {
      (Platform as { OS: string }).OS = 'web';
      URL.createObjectURL = jest.fn(() => 'blob:test');
      URL.revokeObjectURL = jest.fn();
      store.clear();
      fakeStorage.getItem.mockClear();
      fakeStorage.setItem.mockClear();
      (globalThis as Record<string, unknown>).localStorage = fakeStorage;
      if (globalThis.navigator) {
        Object.defineProperty(globalThis.navigator, 'locks', { value: locks(true).manager, configurable: true });
      }
    });

    afterEach(() => {
      (Platform as { OS: string }).OS = origOS;
      (globalThis as Record<string, unknown>).Worker = origWorker;
      (globalThis as Record<string, unknown>).localStorage = origLocalStorage;
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
      if (globalThis.navigator) {
        if (origLocksDesc) Object.defineProperty(globalThis.navigator, 'locks', origLocksDesc);
        else delete (globalThis.navigator as unknown as Record<string, unknown>).locks;
      }
      jest.useRealTimers();
    });

    it('still transitions to mine when new Worker() throws synchronously (e.g. strict CSP / WeChat)', async () => {
      const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      (globalThis as Record<string, unknown>).Worker = jest.fn(() => {
        throw new Error('SecurityError: Worker blocked');
      });
      const whenMine = jest.fn(async () => {});
      let turn = '';
      function Probe() {
        turn = useDatabaseTurn(whenMine);
        return null;
      }
      await act(async () => {
        create(<Probe />);
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
      expect(whenMine).toHaveBeenCalledTimes(1);
      expect(turn).toBe('mine');
      expect(errSpy).toHaveBeenCalled();
      errSpy.mockRestore();
    });

    it('times out a hung slot-cleanup worker after 3s and transitions to mine', async () => {
      jest.useFakeTimers();
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const terminate = jest.fn();
      (globalThis as Record<string, unknown>).Worker = jest.fn(() => ({
        postMessage: jest.fn(),
        terminate,
        onmessage: null,
        onerror: null,
      }));
      const whenMine = jest.fn(async () => {});
      let turn = '';
      function Probe() {
        turn = useDatabaseTurn(whenMine);
        return null;
      }
      await act(async () => {
        create(<Probe />);
      });
      expect(turn).toBe('asking');
      await act(async () => {
        await jest.advanceTimersByTimeAsync(3100);
      });
      expect(terminate).toHaveBeenCalledTimes(1);
      expect(whenMine).toHaveBeenCalledTimes(1);
      expect(turn).toBe('mine');
      expect(warnSpy).toHaveBeenCalled();
      warnSpy.mockRestore();
    });

    it('catches whenMine rejections and still transitions to mine instead of white-screening', async () => {
      const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      (globalThis as Record<string, unknown>).Worker = jest.fn(() => {
        const w: Record<string, any> = {
          terminate: jest.fn(),
          postMessage: () => Promise.resolve().then(() => w.onmessage?.({ data: 0 })),
        };
        return w;
      });
      const whenMine = jest.fn(async () => {
        throw new Error('kv-store failed');
      });
      let turn = '';
      function Probe() {
        turn = useDatabaseTurn(whenMine);
        return null;
      }
      await act(async () => {
        create(<Probe />);
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
      expect(turn).toBe('mine');
      expect(errSpy).toHaveBeenCalled();
      errSpy.mockRestore();
    });

    it('runs freeLeftoverSlots only once per localStorage version marker', async () => {
      const workerMock = jest.fn(() => {
        const w: Record<string, any> = {
          terminate: jest.fn(),
          postMessage: () => Promise.resolve().then(() => w.onmessage?.({ data: 0 })),
        };
        return w;
      });
      (globalThis as Record<string, unknown>).Worker = workerMock;

      function Probe() {
        useDatabaseTurn(async () => {});
        return null;
      }
      await act(async () => {
        create(<Probe />);
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
      expect(workerMock).toHaveBeenCalledTimes(1);
      expect(fakeStorage.setItem).toHaveBeenCalled();

      // Second mount in a new page load sees the localStorage marker and skips spawning a Worker
      await act(async () => {
        create(<Probe />);
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
      expect(workerMock).toHaveBeenCalledTimes(1);
    });
  });
});
