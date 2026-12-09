import type { SQLiteDatabase } from 'expo-sqlite';

import { columnTypes, exportBackup, insertRowsBatched } from '@/db/backup';
import { ATHLETE_FORMAT, BACKUP_FORMAT, fitsColumn, isPristine, retargetId, type AthleteFile, type BackupRow, type BackupValue } from '@/domain/backup';
import { tr } from '@/i18n';

import { bumpDirtyRevUnlocked, withWriteLock } from './lock';
import type { Athlete } from './repo';

type Link = { table: string; from: string; to: string; required: boolean };
type Table = { name: string; links: Link[]; key: string | null; integerKey: boolean };

/** Batch cap below SQLite's historical 999-parameter ceiling (`SQLITE_MAX_VARIABLE_NUMBER`). */
const IN_CHUNK = 500;

/** Every table with the tables it points at and its primary key, read from this database's own schema. */
async function schema(db: SQLiteDatabase): Promise<Table[]> {
  const names = await db.getAllAsync<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_local_%' ORDER BY name",
  );
  return Promise.all(
    names.map(async ({ name }) => {
      const columns = await db.getAllAsync<{ name: string; type: string; pk: number; notnull: number }>(`PRAGMA table_info("${name}")`);
      const requiredCols = new Set(columns.filter((c) => c.notnull > 0).map((c) => c.name));
      const links = (await db.getAllAsync<Omit<Link, 'required'>>(`SELECT "table", "from", "to" FROM pragma_foreign_key_list('${name}')`)).map((l) => ({
        ...l,
        required: requiredCols.has(l.from),
      }));
      const keys = columns.filter((c) => c.pk > 0);
      const key = keys.length === 1 ? keys[0] : null;
      return { name, links, key: key?.name ?? null, integerKey: key?.type.toUpperCase() === 'INTEGER' };
    }),
  );
}

/**
 * Fast O(1) check matching `isPristine(await exportBackup(db))` without exporting the whole database.
 * Falls back to `exportBackup` only in the rare case of a fresh install that has a demo athlete alongside an
 * untouched default athlete, so demo-owned rows in any future table are still ignored.
 */
async function isDbPristineUnlocked(db: SQLiteDatabase, tables: Table[]): Promise<boolean> {
  const hasDemoCol = (await columnTypes(db, 'athlete')).has('is_demo');
  const realAthletes = await db.getAllAsync<BackupRow>(
    hasDemoCol ? 'SELECT * FROM athlete WHERE COALESCE(is_demo, 0) != 1 LIMIT 2' : 'SELECT * FROM athlete LIMIT 2',
  );
  if (
    !isPristine({
      format: BACKUP_FORMAT,
      schema_version: 0,
      exported_at: '',
      tables: { athlete: realAthletes },
    })
  ) {
    return false;
  }
  if (hasDemoCol) {
    const hasDemo = (await db.getFirstAsync('SELECT 1 AS found FROM athlete WHERE is_demo = 1 LIMIT 1')) != null;
    if (hasDemo) return isPristine(await exportBackup(db));
  }
  const otherTables = tables.filter((t) => t.name !== 'athlete').map((t) => t.name);
  if (otherTables.length === 0) return true;
  const check = await db.getFirstAsync<{ empty: number }>(
    `SELECT NOT (${otherTables.map((n) => `EXISTS (SELECT 1 FROM "${n}")`).join(' OR ')}) AS empty`,
  );
  return check?.empty === 1;
}

/**
 * One athlete and every row that points at them, directly or through other rows (sessions → attempts, plans →
 * workouts → sets). Found by following the foreign keys, so tables added by later migrations come along by themselves.
 */
export async function exportAthlete(db: SQLiteDatabase, athleteId: number): Promise<AthleteFile> {
  const version = await db.getFirstAsync<{ user_version: number }>('PRAGMA user_version');
  const tables: Record<string, BackupRow[]> = { athlete: await db.getAllAsync<BackupRow>('SELECT * FROM athlete WHERE id = ?', athleteId) };
  const pending = (await schema(db)).filter((t) => t.name !== 'athlete');
  for (let found = true; found; ) {
    found = false;
    for (const t of pending.filter((t) => !tables[t.name])) {
      // Follow a NOT NULL owning link (e.g. set_log.workout_id), not a nullable optional reference (set_log.trial_id).
      const link = t.links.find((l) => l.required && tables[l.table]) ?? (t.links.some((l) => l.required) ? undefined : t.links.find((l) => tables[l.table]));
      if (!link) continue;
      const parents = tables[link.table].map((r) => r[link.to ?? 'id']);
      let rows: BackupRow[];
      if (parents.length === 0) {
        rows = [];
      } else if (parents.length <= IN_CHUNK) {
        rows = await db.getAllAsync<BackupRow>(`SELECT * FROM "${t.name}" WHERE "${link.from}" IN (${parents.map(() => '?').join(', ')}) ORDER BY rowid`, parents);
      } else {
        const tagged: { rowid: number; row: BackupRow }[] = [];
        for (let i = 0; i < parents.length; i += IN_CHUNK) {
          const batch = parents.slice(i, i + IN_CHUNK);
          const chunk = await db.getAllAsync<BackupRow & { __ja_rowid__: number }>(
            `SELECT rowid AS __ja_rowid__, * FROM "${t.name}" WHERE "${link.from}" IN (${batch.map(() => '?').join(', ')})`,
            batch,
          );
          for (const { __ja_rowid__, ...rest } of chunk) tagged.push({ rowid: __ja_rowid__, row: rest });
        }
        tagged.sort((a, b) => a.rowid - b.rowid);
        rows = tagged.map((item) => item.row);
      }
      tables[t.name] = rows;
      found = true;
    }
  }
  return { format: ATHLETE_FORMAT, schema_version: version?.user_version ?? 0, exported_at: new Date().toISOString(), tables };
}

/**
 * The athlete on this phone the file came from or went to before: added at the same moment (to the millisecond, and
 * copied unchanged by export, import and restore), whatever either phone renamed them to since.
 */
export async function findSameAthlete(db: SQLiteDatabase, file: AthleteFile): Promise<Athlete | null> {
  const a = file.tables.athlete[0];
  const row = await db.getFirstAsync<{ id: number }>('SELECT id FROM athlete WHERE created_at = ? ORDER BY (name = ?) DESC, id LIMIT 1', a.created_at ?? '', a.name);
  return row && (await db.getFirstAsync<Athlete>('SELECT * FROM athlete WHERE id = ?', row.id));
}

export type AthleteImport = { ok: true; athleteId: number } | { ok: false; problem: string };

/**
 * Adds the athlete in the file next to the people on this phone, all or nothing. With `replace`, that athlete's records
 * give way to the file's (see findSameAthlete) and the athlete keeps their id. A phone that holds nothing yet (a new
 * install) loses its empty default athlete, unless `keepExisting` is set: demo mode uses that so leaving the sample
 * athlete still has the real profile to return to. Rows get new ids after this phone's, so nothing here is overwritten;
 * table and column names come from this database's schema, never from the file. Expects a file checked by parseAthleteFile.
 */
export async function importAthlete(db: SQLiteDatabase, file: AthleteFile, opts: { replace?: number; keepExisting?: boolean } = {}): Promise<AthleteImport> {
  return withWriteLock(db, async () => {
    let athleteId = 0;
    try {
      await db.withTransactionAsync(async () => {
        await db.execAsync('PRAGMA defer_foreign_keys = ON');
        const allTables = await schema(db);
        const pristine = opts.keepExisting ? false : await isDbPristineUnlocked(db, allTables);
        if (opts.replace != null) await db.runAsync('DELETE FROM athlete WHERE id = ?', opts.replace);
        else if (pristine) await db.runAsync('DELETE FROM athlete');

        const tables = allTables.filter((t) => file.tables[t.name]?.length);
        // New ids for every row first, so links can be rewritten in any table order.
        const ids = new Map<string, Map<BackupValueKey, BackupValueKey>>();
        for (const t of tables) {
          const rows = file.tables[t.name];
          const map = new Map<BackupValueKey, BackupValueKey>();
          if (t.name === 'athlete' && opts.replace != null) map.set(rows[0].id as number, opts.replace);
          else if (t.integerKey && t.key) {
            // After both the highest id and the AUTOINCREMENT counter, which never hands out a deleted row's id again.
            const top = await db.getFirstAsync<{ n: number | null }>(`SELECT MAX(n) AS n FROM (SELECT MAX("${t.key}") AS n FROM "${t.name}" UNION ALL SELECT seq FROM sqlite_sequence WHERE name = ?)`, t.name);
            let next = (top?.n ?? 0) + 1;
            for (const r of [...rows].sort((a, b) => Number(a[t.key!]) - Number(b[t.key!]))) map.set(r[t.key!] as number, next++);
          }
          ids.set(t.name, map);
        }
        const athletes = (ids.get('athlete') ?? new Map()) as Map<number, number>;
        const workouts = (ids.get('workout') ?? new Map()) as Map<number, number>;
        for (const t of tables) {
          if (!t.key || t.integerKey) continue;
          const map = new Map<BackupValueKey, BackupValueKey>();
          for (const r of file.tables[t.name]) {
            const id = retargetId(String(r[t.key]), athletes, workouts);
            // A copy of an athlete already here under another name: their random session ids are taken.
            const taken = await db.getFirstAsync(`SELECT 1 FROM "${t.name}" WHERE "${t.key}" = ?`, id);
            map.set(r[t.key] as string, taken ? `${id}-${Math.random().toString(36).slice(2, 6)}` : id);
          }
          ids.set(t.name, map);
        }

        for (const t of tables) {
          const types = await columnTypes(db, t.name);
          const prepared: { cols: string[]; values: BackupValue[] }[] = [];
          for (const row of file.tables[t.name]) {
            const out: BackupRow = {};
            for (const [c, v] of Object.entries(row)) {
              if (!types.has(c)) continue;
              if (!fitsColumn(types.get(c)!, v)) throw new Error(`${t.name}.${c}: a value of the wrong type`);
              const link = c === t.key ? t.name : t.links.find((l) => l.from === c)?.table;
              const moved = link != null && v != null ? ids.get(link)?.get(v) : undefined;
              // Every link must lead to a row the file brings: one that named a row already here (by its id, or the id
              // as text) would hang this row on someone else on the phone, the owner included.
              if (link != null && v != null && moved === undefined) throw new Error(`${t.name}.${c} points outside the file`);
              out[c] = moved ?? v;
            }
            const cols = Object.keys(out);
            prepared.push({ cols, values: cols.map((c) => out[c]) });
          }
          await insertRowsBatched(db, t.name, prepared);
        }
        athleteId = athletes.get(file.tables.athlete[0].id as number) ?? 0;
        if (file.tables.athlete[0]?.is_demo !== 1) await bumpDirtyRevUnlocked(db);
      });
    } catch (err) {
      console.error('[db] importAthlete failed:', err);
      return { ok: false, problem: tr('文件里的数据有问题，没有导入，手机上原来的数据保持不变。') };
    }
    return { ok: true, athleteId };
  });
}

type BackupValueKey = string | number;
