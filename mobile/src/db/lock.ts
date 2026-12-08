import type { SQLiteDatabase } from 'expo-sqlite';

export type LocalSyncState = {
  dirtyRev: number;
  syncedRev: number;
  lastHash: string | null;
};

/**
 * Per-database write queues, keyed by `databasePath` when present (so multiple handles to the same web OPFS file
 * serialize against the same shared SQLite connection) or by the database instance itself (e.g. in-memory test DBs).
 *
 * `expo-sqlite`'s `withTransactionAsync` is non-exclusive on shared connections and `withExclusiveTransactionAsync`
 * throws on Web, so a JS mutex queue is the one mechanism that works identically on iOS, Android, Web and Jest.
 */
const queues = new Map<unknown, Promise<void>>();

/** Runs `fn` exclusively with respect to other locked writers on the same database. */
export function withWriteLock<T>(db: SQLiteDatabase, fn: () => Promise<T>): Promise<T> {
  const key = db.databasePath ?? db;
  const prev = queues.get(key) ?? Promise.resolve();
  const result = prev.then(fn);
  const tail = result.then(
    () => {},
    () => {},
  );
  queues.set(key, tail);
  tail.then(() => {
    if (queues.get(key) === tail) queues.delete(key);
  });
  return result;
}

/**
 * Increments `_local_sync_state.dirty_rev`. Must only be called while holding `withWriteLock` (typically inside the
 * same transaction as the write so rollbacks never advance `dirty_rev`).
 */
export async function bumpDirtyRevUnlocked(db: SQLiteDatabase): Promise<void> {
  await db.runAsync(
    `INSERT INTO _local_sync_state (id, dirty_rev, synced_rev, last_hash) VALUES (1, 1, -1, NULL)
     ON CONFLICT(id) DO UPDATE SET dirty_rev = dirty_rev + 1`,
  );
}

/** Reads the local sync revision counters directly (caller decides whether to hold `withWriteLock`). */
export async function readSyncStateUnlocked(db: SQLiteDatabase): Promise<LocalSyncState> {
  const row = await db.getFirstAsync<{ dirty_rev: number; synced_rev: number; last_hash: string | null }>(
    'SELECT dirty_rev, synced_rev, last_hash FROM _local_sync_state WHERE id = 1',
  );
  if (!row) return { dirtyRev: 0, syncedRev: -1, lastHash: null };
  return { dirtyRev: row.dirty_rev, syncedRev: row.synced_rev, lastHash: row.last_hash };
}

/** Reads the local sync revision counters without acquiring a write lock (single-row PK read). */
export function readSyncState(db: SQLiteDatabase): Promise<LocalSyncState> {
  return readSyncStateUnlocked(db);
}

/**
 * Records that `expectedDirtyRev` matches `hash` in the cloud. Only updates when `dirty_rev` has not moved on since
 * the sync started, so concurrent writes recorded during an upload are never falsely marked clean.
 */
export async function markSyncedIfUnchanged(db: SQLiteDatabase, expectedDirtyRev: number, hash: string): Promise<void> {
  await withWriteLock(db, async () => {
    const current = await readSyncStateUnlocked(db);
    if (current.dirtyRev !== expectedDirtyRev) return;
    await db.runAsync(
      `INSERT INTO _local_sync_state (id, dirty_rev, synced_rev, last_hash) VALUES (1, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET synced_rev = excluded.synced_rev, last_hash = excluded.last_hash`,
      expectedDirtyRev,
      expectedDirtyRev,
      hash,
    );
  });
}

/**
 * Advances `dirty_rev` and marks it synced to `hash` in one step (used inside `withWriteLock` after a cloud restore
 * commits, so the restored DB is immediately clean relative to the cloud).
 */
export async function markRestoredSyncedUnlocked(db: SQLiteDatabase, hash: string): Promise<void> {
  await db.runAsync(
    `INSERT INTO _local_sync_state (id, dirty_rev, synced_rev, last_hash) VALUES (1, 1, 1, ?)
     ON CONFLICT(id) DO UPDATE SET dirty_rev = dirty_rev + 1, synced_rev = dirty_rev + 1, last_hash = excluded.last_hash`,
    hash,
  );
}

/**
 * Serializes a write transaction with `withWriteLock` and bumps `_local_sync_state.dirty_rev` inside the same
 * transaction (unless `bumpDirty: false`).
 */
export function withWriteTx<T>(db: SQLiteDatabase, fn: () => Promise<T>, opts: { bumpDirty?: boolean } = {}): Promise<T> {
  const bump = opts.bumpDirty !== false;
  return withWriteLock(db, async () => {
    let out!: T;
    await db.withTransactionAsync(async () => {
      out = await fn();
      if (bump) await bumpDirtyRevUnlocked(db);
    });
    return out;
  });
}
