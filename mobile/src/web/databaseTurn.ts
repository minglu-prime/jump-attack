import { useEffect, useState } from 'react';
import { Platform } from 'react-native';

const LOCK = 'jump-attack-db';
const FALLBACK_TIMEOUT_MS = 3000;
const SLOTS_CLEANED_KEY = 'jump-attack-slots-cleaned-v1';

/**
 * The web database keeps its files open exclusively (OPFS access handles), so only one tab can have it: a second
 * tab fails to open it. Resolves once this page holds the lock, which it keeps until the page goes; `onWait` runs
 * first when another tab has it.
 */
export function holdDatabase(locks: LockManager | undefined, onWait: () => void): Promise<void> {
  if (!locks) return Promise.resolve();
  return new Promise((granted) => {
    let settled = false;
    let waitingOnOtherTab = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(probeTimer);
      granted();
    };
    const keep = () => {
      finish();
      return new Promise<never>(() => {});
    };
    // Guard against restricted/broken browsers where navigator.locks.request hangs without calling back.
    const probeTimer = setTimeout(() => {
      if (!settled && !waitingOnOtherTab) {
        console.warn('Database lock probe timed out after 3s, opening anyway.');
        finish();
      }
    }, FALLBACK_TIMEOUT_MS);

    try {
      locks
        .request(LOCK, { ifAvailable: true }, (lock) => {
          clearTimeout(probeTimer);
          if (lock) return keep();
          waitingOnOtherTab = true;
          onWait();
          try {
            locks.request(LOCK, keep).catch(openAnyway(finish));
          } catch (e) {
            openAnyway(finish)(e);
          }
          return undefined;
        })
        .catch(openAnyway(finish));
    } catch (e) {
      openAnyway(finish)(e);
    }
  });
}

// A lock manager that fails says nothing about the database: open it anyway, and say why there was no wait.
const openAnyway = (granted: () => void) => (e: unknown) => {
  console.error('Could not take the database lock, opening without it:', e);
  granted();
};

// Runs in a throwaway worker, the only place a database file can be opened the way the database opens it.
const FREE_LEFTOVERS = `onmessage = async () => {
  let freed = 0;
  try {
    let dir;
    try {
      dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('expo-sqlite');
    } catch (e) {
      if (e.name !== 'NotFoundError') throw e;
    }
    if (dir) for await (const [, f] of dir) {
      if (f.kind !== 'file') continue;
      const h = await f.createSyncAccessHandle();
      try {
        const head = new Uint8Array(512);
        h.read(head, { at: 0 });
        const end = head.indexOf(0);
        const path = new TextDecoder().decode(head.subarray(0, end < 0 ? head.length : end));
        if (path && !path.startsWith('/')) {
          h.truncate(0);
          h.flush();
          freed++;
        }
      } finally {
        h.close();
      }
    }
    postMessage(freed);
  } catch (e) {
    postMessage(String(e));
  }
};`;

/**
 * The browser's database has six file slots. Before expo-sqlite 58.0.18, two opens at start-up could set it up twice
 * and leave slots tied to unnamed temporary databases that nothing opens again; with the slots full, SQLite can't
 * make the journal a write needs, so nothing saves. A slot's header holds its file's path: a named file's starts
 * with '/', an unnamed one's doesn't. Emptying those slots makes expo-sqlite take them as free again. Runs while
 * this page holds the lock and before anything here opens the database, so no one has the files open.
 */
function freeLeftoverSlots(): Promise<void> {
  try {
    if (typeof globalThis.localStorage !== 'undefined' && globalThis.localStorage.getItem(SLOTS_CLEANED_KEY) === '1') {
      return Promise.resolve();
    }
  } catch (e) {
    console.warn('Could not read slot cleanup marker from localStorage:', e);
  }
  return new Promise((done) => {
    if (typeof Worker !== 'function' || typeof Blob !== 'function' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
      console.warn('Worker API unavailable, skipping database slot cleanup.');
      done();
      return;
    }
    let url: string | null = null;
    let worker: Worker | null = null;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const finish = (result: number | string, timedOut = false) => {
      if (settled) return;
      settled = true;
      if (timer != null) clearTimeout(timer);
      try {
        worker?.terminate();
      } catch (e) {
        console.warn('Could not terminate slot cleanup worker:', e);
      }
      if (url) {
        try {
          URL.revokeObjectURL(url);
        } catch (e) {
          console.warn('Could not revoke slot cleanup worker URL:', e);
        }
      }
      if (timedOut) {
        console.warn('Database slot cleanup timed out after 3s, continuing anyway.');
      } else if (typeof result === 'string') {
        console.error('Could not check the database file slots:', result);
      } else {
        if (result > 0) console.info(`Freed ${result} database file slot(s) left by unnamed temporary databases.`);
        try {
          if (typeof globalThis.localStorage !== 'undefined') globalThis.localStorage.setItem(SLOTS_CLEANED_KEY, '1');
        } catch (e) {
          console.warn('Could not persist slot cleanup marker in localStorage:', e);
        }
      }
      done();
    };

    try {
      url = URL.createObjectURL(new Blob([FREE_LEFTOVERS], { type: 'text/javascript' }));
      worker = new Worker(url);
      timer = setTimeout(() => finish('timeout', true), FALLBACK_TIMEOUT_MS);
      worker.onmessage = (e: MessageEvent<number | string>) => finish(e.data);
      worker.onerror = (e) => finish(e.message || 'Worker error');
      worker.postMessage(null);
    } catch (e) {
      finish(e instanceof Error ? e.message : String(e));
    }
  });
}

function runWithTimeout(task: () => Promise<void>, label: string): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      console.warn(`${label} timed out after 3s, continuing anyway.`);
      done();
    }, FALLBACK_TIMEOUT_MS);
    try {
      Promise.resolve(task())
        .catch((e) => {
          console.error(`${label} failed, continuing anyway:`, e);
        })
        .finally(done);
    } catch (e) {
      console.error(`${label} threw synchronously, continuing anyway:`, e);
      done();
    }
  });
}

/**
 * Whether this page may open the database yet: 'other' while another tab has it. On the web nothing may touch
 * expo-sqlite before 'mine', so the start-up reads that need it go in `whenMine`, awaited just before. On the phone
 * the app starts up as it always did.
 */
export function useDatabaseTurn(whenMine: () => Promise<void>): 'mine' | 'asking' | 'other' {
  const [turn, setTurn] = useState<'mine' | 'asking' | 'other'>(Platform.OS === 'web' ? 'asking' : 'mine');
  useEffect(() => {
    if (Platform.OS !== 'web') return;
    let cancelled = false;
    holdDatabase(globalThis.navigator?.locks, () => {
      if (!cancelled) setTurn('other');
    })
      .then(freeLeftoverSlots)
      .then(() => runWithTimeout(whenMine, 'Web database startup'))
      .catch((e) => {
        console.error('Could not finish web database turn setup, opening anyway:', e);
      })
      .finally(() => {
        if (!cancelled) setTurn('mine');
      });
    return () => {
      cancelled = true;
    };
    // Once per page: the lock it takes is held until the page goes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return turn;
}
