import type { SQLiteDatabase } from 'expo-sqlite';

import { BACKUP_FORMAT, fitsColumn, type Backup, type BackupRow, type BackupValue } from '@/domain/backup';
import { tr } from '@/i18n';

import { bumpDirtyRevUnlocked, markRestoredSyncedUnlocked, withWriteLock } from './lock';

type Fk = { table: string; from: string; to: string };
type TableMeta = { name: string; pk: string | null; links: Fk[] };

async function tableNames(db: SQLiteDatabase): Promise<string[]> {
  const rows = await db.getAllAsync<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_local_%' ORDER BY name",
  );
  return rows.map((r) => r.name);
}

async function tableMeta(db: SQLiteDatabase): Promise<TableMeta[]> {
  return Promise.all(
    (await tableNames(db)).map(async (name) => {
      const columns = await db.getAllAsync<{ name: string; pk: number }>(`PRAGMA table_info("${name}")`);
      const pks = columns.filter((c) => c.pk > 0);
      const links = await db.getAllAsync<Fk>(`SELECT "table", "from", "to" FROM pragma_foreign_key_list('${name}')`);
      return { name, pk: pks.length === 1 ? pks[0].name : null, links };
    }),
  );
}

function rowKey(row: BackupRow, pk: string | null): string {
  return pk ? String(row[pk]) : JSON.stringify(row);
}

/**
 * Primary keys of every row that belongs to an `is_demo = 1` athlete, found by following foreign keys, so a table
 * added later is left out of the backup too. Empty when this database has no demo flag yet.
 */
async function demoOwnedKeys(db: SQLiteDatabase, meta: TableMeta[], rowsOf: (name: string) => Promise<BackupRow[]>): Promise<Map<string, Set<string>>> {
  const owned = new Map<string, Set<string>>();
  const athlete = meta.find((t) => t.name === 'athlete');
  if (!athlete?.pk || !(await columnTypes(db, 'athlete')).has('is_demo')) return owned;
  const demos = (await rowsOf('athlete')).filter((r) => r.is_demo === 1);
  if (!demos.length) return owned;
  owned.set('athlete', new Set(demos.map((r) => rowKey(r, athlete.pk))));
  let grew = true;
  while (grew) {
    grew = false;
    for (const t of meta) {
      if (t.name === 'athlete') continue;
      const links = t.links.filter((l) => (owned.get(l.table)?.size ?? 0) > 0);
      if (!links.length) continue;
      const set = owned.get(t.name) ?? new Set<string>();
      for (const row of await rowsOf(t.name)) {
        const hit = links.some((l) => row[l.from] != null && owned.get(l.table)!.has(String(row[l.from])));
        if (!hit) continue;
        const key = rowKey(row, t.pk);
        if (!set.has(key)) {
          set.add(key);
          grew = true;
        }
      }
      if (set.size) owned.set(t.name, set);
    }
  }
  return owned;
}

/** Each column of a table this database has, with its declared type (checked with fitsColumn before a file's values go in). */
export async function columnTypes(db: SQLiteDatabase, table: string): Promise<Map<string, string>> {
  return new Map((await db.getAllAsync<{ name: string; type: string }>(`PRAGMA table_info("${table}")`)).map((c) => [c.name, c.type]));
}

/**
 * Every table, as stored, except sample athletes and the rows that belong to them. A backup is what moves to another
 * phone and what cloud sync uploads, so demo data must not be in it: it would overwrite a real history, or make this
 * phone look different from the cloud and ask which side to keep.
 */
export async function exportBackup(db: SQLiteDatabase): Promise<Backup> {
  const version = await db.getFirstAsync<{ user_version: number }>('PRAGMA user_version');
  const meta = await tableMeta(db);
  const cache = new Map<string, BackupRow[]>();
  const rowsOf = async (name: string) => {
    const hit = cache.get(name);
    if (hit) return hit;
    const rows = await db.getAllAsync<BackupRow>(`SELECT * FROM "${name}" ORDER BY rowid`);
    cache.set(name, rows);
    return rows;
  };
  const owned = await demoOwnedKeys(db, meta, rowsOf);
  const tables: Backup['tables'] = {};
  for (const t of meta) {
    const rows = await rowsOf(t.name);
    const drop = owned.get(t.name);
    tables[t.name] = drop?.size ? rows.filter((r) => !drop.has(rowKey(r, t.pk))) : rows;
  }
  return { format: BACKUP_FORMAT, schema_version: version?.user_version ?? 0, exported_at: new Date().toISOString(), tables };
}

/** Max rows per multi-value INSERT (also bounded by <= 900 SQLite bind parameters per statement). */
const MAX_INSERT_BATCH_ROWS = 80;
const MAX_INSERT_BATCH_PARAMS = 900;

/**
 * Inserts rows into `table` using batched multi-value `INSERT` statements (50-80 rows per call when rows share the
 * same column list), cutting RN/OPFS bridge round trips by ~50-80x while preserving exact row insertion order.
 */
export async function insertRowsBatched(db: SQLiteDatabase, table: string, rows: { cols: string[]; values: BackupValue[] }[]): Promise<void> {
  let batchCols: string[] | null = null;
  let batchKey = '';
  let batchValues: BackupValue[] = [];
  let batchCount = 0;
  let batchLimit = MAX_INSERT_BATCH_ROWS;

  const flush = async () => {
    if (batchCount === 0 || !batchCols) return;
    if (batchCols.length === 0) {
      for (let i = 0; i < batchCount; i++) await db.runAsync(`INSERT INTO "${table}" DEFAULT VALUES`);
    } else {
      const colList = batchCols.map((c) => `"${c}"`).join(', ');
      const tuple = `(${batchCols.map(() => '?').join(', ')})`;
      const placeholders = Array.from({ length: batchCount }, () => tuple).join(', ');
      await db.runAsync(`INSERT INTO "${table}" (${colList}) VALUES ${placeholders}`, batchValues);
    }
    batchCols = null;
    batchKey = '';
    batchValues = [];
    batchCount = 0;
  };

  for (const { cols, values } of rows) {
    const key = cols.join('\0');
    if (batchCount > 0 && (key !== batchKey || batchCount >= batchLimit)) {
      await flush();
    }
    if (batchCount === 0) {
      batchCols = cols;
      batchKey = key;
      batchLimit = Math.max(1, Math.min(MAX_INSERT_BATCH_ROWS, Math.floor(MAX_INSERT_BATCH_PARAMS / Math.max(1, cols.length))));
    }
    for (const v of values) batchValues.push(v);
    batchCount += 1;
  }
  await flush();
}

/**
 * Inner restore that expects the caller to already hold `withWriteLock(db, ...)`. Used by `syncWithCloud` so the
 * `dirty_rev` re-check and full restore run atomically under the same lock.
 */
export async function restoreBackupUnlocked(
  db: SQLiteDatabase,
  backup: Backup,
  opts: { syncedHash?: string } = {},
): Promise<{ ok: true } | { ok: false; problem: string }> {
  try {
    await db.withTransactionAsync(async () => {
      await db.execAsync('PRAGMA defer_foreign_keys = ON');
      const names = await tableNames(db);
      for (const name of names) await db.runAsync(`DELETE FROM "${name}"`);
      for (const name of names) {
        const rows = backup.tables[name];
        if (!rows?.length) continue;
        const types = await columnTypes(db, name);
        const prepared: { cols: string[]; values: BackupValue[] }[] = [];
        for (const row of rows) {
          const cols = Object.keys(row).filter((c) => types.has(c));
          if (cols.some((c) => !fitsColumn(types.get(c)!, row[c]))) throw new Error(`${name}: a value of the wrong type`);
          prepared.push({ cols, values: cols.map((c) => row[c]) });
        }
        await insertRowsBatched(db, name, prepared);
      }
      if (opts.syncedHash != null) await markRestoredSyncedUnlocked(db, opts.syncedHash);
      else await bumpDirtyRevUnlocked(db);
    });
  } catch (err) {
    console.error('[db] restoreBackup failed:', err);
    return { ok: false, problem: tr('备份里的数据有问题，没有恢复，手机上原来的数据保持不变。') };
  }
  return { ok: true };
}

/**
 * Replaces everything on this device with the backup, all or nothing. Expects a backup checked by
 * parseBackup. Table and column names come from this database's schema, never from the backup.
 * Foreign keys are checked at commit, so tables can be filled in any order.
 */
export function restoreBackup(db: SQLiteDatabase, backup: Backup): Promise<{ ok: true } | { ok: false; problem: string }> {
  return withWriteLock(db, () => restoreBackupUnlocked(db, backup));
}
