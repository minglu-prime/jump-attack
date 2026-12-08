import type { SQLiteDatabase } from 'expo-sqlite';

import { exportBackup, restoreBackupUnlocked } from '@/db/backup';
import { markSyncedIfUnchanged, readSyncState, readSyncStateUnlocked, withWriteLock } from '@/db/lock';
import { LATEST_VERSION } from '@/db/migrations';
import { backupHash, describeBackup, isPristine, parseBackupObject } from '@/domain/backup';
import { toISODate } from '@/domain/dates';
import { decideSync } from '@/domain/sync';
import { tr } from '@/i18n';

import type { CloudBackups } from './cloud';

/** Where a device keeps the hash it last synced, e.g. expo-sqlite/kv-store. */
export type SyncMemory = { getItem(key: string): Promise<string | null>; setItem(key: string, value: string): Promise<void> };

export type SyncOutcome =
  | { kind: 'nothing' | 'uploaded' | 'downloaded' }
  /** Both sides changed; `phone` and `cloud` say what each holds, for the person to pick one. */
  | { kind: 'conflict'; phone: string; cloud: string; cloudAt: string }
  | { kind: 'failed'; problem: string };

/** Which side to keep after a conflict. */
export type SyncChoice = 'phone' | 'cloud';

export type SyncOptions = { timeoutMs?: number };

export const SYNC_TIMEOUT_MS = 15_000;

const lastKey = (userId: string) => `sync-last-hash:${userId}`;
const OFFLINE = '连不上云端，数据还在手机上，下次打开 App 会再试。';

class SyncTimeoutError extends Error {
  constructor(ms: number) {
    super(`Cloud sync request timed out after ${ms} ms`);
    this.name = 'SyncTimeoutError';
  }
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new SyncTimeoutError(ms)), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function classifySyncError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  const meta = typeof err === 'object' && err !== null ? (err as { status?: number; code?: string }) : {};
  const status = meta.status;
  const code = meta.code;

  if (err instanceof SyncTimeoutError || /\b(timed?\s*out|timeout|aborted)\b/i.test(msg)) {
    // i18n-ignore: sync error classification added in phase 1
    return '云端响应超时，数据还在手机上，稍后会再试。';
  }
  if (status === 401 || /\b(jwt|token.*expired|unauthorized|not authenticated)\b/i.test(msg)) {
    // i18n-ignore: sync error classification added in phase 1
    return '云端登录已过期，请重新登录后再同步。';
  }
  if (status === 403 || code === '42501' || /permission denied|row-level security|\bforbidden\b/i.test(msg)) {
    // i18n-ignore: sync error classification added in phase 1
    return '云端权限不足，请重新登录或检查云端配置。';
  }
  if (status === 413 || code === '53100' || /payload too large|entity too large|disk full|quota|storage limit/i.test(msg)) {
    // i18n-ignore: sync error classification added in phase 1
    return '云端备份空间不足或数据过大，未能上传；手机上的数据不受影响。';
  }
  if (code === 'SQLITE_BUSY' || /sqlite_busy|database is locked|\bsqlite\b/i.test(msg)) {
    // i18n-ignore: sync error classification added in phase 1
    return '本地数据库正忙，稍后会自动重试同步。';
  }
  return tr(OFFLINE);
}

/** One round of sync for the signed-in account. Never throws: failures come back as an outcome. */
export async function syncWithCloud(
  db: SQLiteDatabase,
  cloud: CloudBackups,
  memory: SyncMemory,
  userId: string,
  device: string,
  choice?: SyncChoice,
  opts: SyncOptions = {},
): Promise<SyncOutcome> {
  const timeoutMs = opts.timeoutMs ?? SYNC_TIMEOUT_MS;
  try {
    const startState = await readSyncState(db);
    const lastHash = await memory.getItem(lastKey(userId));
    const meta = await withTimeout(cloud.latest(), timeoutMs);

    // Fast path: zero local writes since last sync and cloud still holds the exact same hash.
    if (
      !choice &&
      startState.dirtyRev === startState.syncedRev &&
      startState.lastHash != null &&
      lastHash === startState.lastHash &&
      meta != null &&
      meta.hash === startState.lastHash
    ) {
      return { kind: 'nothing' };
    }

    const exportDirtyRev = (await readSyncState(db)).dirtyRev;
    const local = await exportBackup(db);
    const localHash = backupHash(local);
    const action = choice
      ? choice === 'phone'
        ? 'upload'
        : 'download'
      : decideSync({ localHash, localPristine: isPristine(local), lastHash, cloud: meta && { hash: meta.hash, updatedAt: meta.updatedAt } });

    if (action === 'nothing') {
      if (meta && meta.hash === localHash) {
        if (lastHash !== localHash) await memory.setItem(lastKey(userId), localHash);
        await markSyncedIfUnchanged(db, exportDirtyRev, localHash);
      }
      return { kind: 'nothing' };
    }
    if (action === 'upload') {
      await withTimeout(cloud.upload({ backup: local, hash: localHash, device, date: toISODate(new Date()) }), timeoutMs);
      await memory.setItem(lastKey(userId), localHash);
      await markSyncedIfUnchanged(db, exportDirtyRev, localHash);
      return { kind: 'uploaded' };
    }

    const remote = await withTimeout(cloud.download(), timeoutMs);
    if (!remote) return { kind: 'nothing' };
    const parsed = parseBackupObject(remote.data, LATEST_VERSION);
    if (action === 'conflict') {
      return { kind: 'conflict', phone: describeBackup(local), cloud: parsed.ok ? describeBackup(parsed.backup) : tr('无法读取'), cloudAt: meta?.updatedAt ?? '' };
    }
    if (!parsed.ok) return { kind: 'failed', problem: parsed.problem };

    // Re-check dirty_rev under the write lock before overwriting the local database so any write recorded while the
    // download was in flight is never silently wiped out.
    const outcome = await withWriteLock<SyncOutcome>(db, async () => {
      const currentState = await readSyncStateUnlocked(db);
      if (currentState.dirtyRev !== exportDirtyRev) {
        const freshLocal = await exportBackup(db);
        if (backupHash(freshLocal) === remote.hash) {
          return { kind: 'nothing' };
        }
        return { kind: 'conflict', phone: describeBackup(freshLocal), cloud: describeBackup(parsed.backup), cloudAt: meta?.updatedAt ?? '' };
      }
      // Remember the cloud's hash, not the restored data's: an older backup gains default columns here,
      // which then reads as a local change and is uploaded once, instead of being downloaded on every sync.
      const restored = await restoreBackupUnlocked(db, parsed.backup, { syncedHash: remote.hash });
      if (!restored.ok) return { kind: 'failed', problem: restored.problem };
      return { kind: 'downloaded' };
    });

    if (outcome.kind === 'downloaded') {
      await memory.setItem(lastKey(userId), remote.hash);
    }
    return outcome;
  } catch (err) {
    console.error('[sync] syncWithCloud failed:', err);
    return { kind: 'failed', problem: classifySyncError(err) };
  }
}
