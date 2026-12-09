import type { SQLiteDatabase } from 'expo-sqlite';

import { LATEST_VERSION, migrate } from '../migrations';
import { listAthletes, listTrials } from '../repo';
import { openMemoryDb } from '../testing/memoryDb';

/**
 * A handle to `connection` the way the web build opens it: every SQLiteDatabase opened on the same file shares one
 * SQLite connection in the worker, and each call is a round trip to that worker (a timer turn stands in for it).
 * withTransactionAsync is expo-sqlite's own: BEGIN, the task, COMMIT, and on any error a ROLLBACK whose failure is ignored.
 */
function webHandle(connection: SQLiteDatabase): SQLiteDatabase {
  const roundTrip = <A extends unknown[], R>(call: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      return call(...args);
    };
  const handle = {
    databasePath: 'jump-attack.db',
    isInTransactionAsync: roundTrip(() => connection.isInTransactionAsync()),
    execAsync: roundTrip((sql: string) => connection.execAsync(sql)),
    runAsync: roundTrip((sql: string, ...args: unknown[]) => connection.runAsync(sql, ...(args as []))),
    getAllAsync: roundTrip((sql: string, ...args: unknown[]) => connection.getAllAsync(sql, ...(args as []))),
    getFirstAsync: roundTrip((sql: string, ...args: unknown[]) => connection.getFirstAsync(sql, ...(args as []))),
    async withTransactionAsync(task: () => Promise<void>) {
      try {
        await handle.execAsync('BEGIN');
        await task();
        await handle.execAsync('COMMIT');
      } catch (e) {
        try {
          await handle.execAsync('ROLLBACK');
        } catch {
          // As in expo-sqlite: keep the original error.
        }
        throw e;
      }
    },
  };
  return handle as unknown as SQLiteDatabase;
}

async function version(db: SQLiteDatabase): Promise<number | undefined> {
  return (await db.getFirstAsync<{ user_version: number }>('PRAGMA user_version'))?.user_version;
}

/** Each start's outcome, so a failure shows its message. */
async function startTwice(connection: SQLiteDatabase): Promise<string[]> {
  const runs = await Promise.allSettled([migrate(webHandle(connection)), migrate(webHandle(connection))]);
  return runs.map((r) => (r.status === 'rejected' ? String(r.reason) : r.status));
}

describe('migrate on the web, where every handle to the file shares one connection', () => {
  // The database provider starting again before the first upgrade finished. Unguarded, the second start's BEGIN fails,
  // its ROLLBACK ends the first start's transaction, and the first start's COMMIT throws
  // "cannot commit - no transaction is active": the error the web version showed on launch.
  it('lets two overlapping starts upgrade a new database once, without ending each other’s transactions', async () => {
    const connection = openMemoryDb();
    expect(await startTwice(connection)).toEqual(['fulfilled', 'fulfilled']);
    // v14 is athlete.is_demo; v15 adds workout.swaps; v16 adds trial_session_value and _local_sync_state; v17 adds trial_track.
    expect(LATEST_VERSION).toBe(17);
    expect(await version(connection)).toBe(LATEST_VERSION);
    expect(await listAthletes(connection)).toHaveLength(1);
  });

  it('keeps the data of an older database that two overlapping starts upgrade', async () => {
    const connection = openMemoryDb();
    await migrate(connection);
    // Back to version 7 (before the dunk attempts): drop what later migrations added, keep the rows from before.
    await connection.execAsync(`
      DROP TABLE dunk_attempt;
      DROP TABLE knee_pain;
      DROP TABLE _local_sync_state;
      DROP TABLE trial_track;
      DROP INDEX trial_session_value;
      ALTER TABLE athlete DROP COLUMN goal_date;
      ALTER TABLE athlete DROP COLUMN is_demo;
      ALTER TABLE workout DROP COLUMN session_rpe;
      ALTER TABLE workout DROP COLUMN duration_min;
      ALTER TABLE workout DROP COLUMN swaps;
      ALTER TABLE set_log DROP COLUMN trial_id;
      PRAGMA user_version = 7;
    `);
    await connection.runAsync("UPDATE athlete SET name = 'Sam', standing_reach_cm = 248 WHERE id = 1");
    await connection.runAsync("INSERT INTO test_session (id, athlete_id, metric_code, started_at) VALUES ('s', 1, 'cmj', '2026-10-01T10:00:00Z')");
    await connection.runAsync("INSERT INTO trial (session_id, value) VALUES ('s', 52.5)");

    expect(await startTwice(connection)).toEqual(['fulfilled', 'fulfilled']);
    expect(await version(connection)).toBe(LATEST_VERSION);
    expect(await listAthletes(connection)).toEqual([expect.objectContaining({ id: 1, name: 'Sam', standing_reach_cm: 248, goal_date: null })]);
    expect(await listTrials(connection, 's')).toEqual([expect.objectContaining({ value: 52.5 })]);
  });

  // The error screen's retry opens the file again and gets the same connection back.
  it('finishes the upgrade when an earlier start left the shared connection inside a transaction', async () => {
    const connection = openMemoryDb();
    await connection.execAsync('BEGIN');
    await migrate(webHandle(connection));
    expect(await version(connection)).toBe(LATEST_VERSION);
    expect(await listAthletes(connection)).toHaveLength(1);
  });
});

/** Every table's columns and every index, ignoring column order (a repaired column lands at the end). */
async function schema(db: SQLiteDatabase): Promise<string[]> {
  const objects = await db.getAllAsync<{ type: string; name: string }>("SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'");
  const out: string[] = [];
  for (const o of objects) {
    if (o.type !== 'table') out.push(`${o.type} ${o.name}`);
    else for (const c of await db.getAllAsync<{ name: string; type: string }>(`PRAGMA table_info("${o.name}")`)) out.push(`${o.name}.${c.name} ${c.type}`);
  }
  return out.sort();
}

/**
 * A handle that loses the `skip`-th migration the way an overlapping start used to: its changes rolled back while
 * `PRAGMA user_version` still moved past it.
 */
function losingMigration(connection: SQLiteDatabase, skip: number): SQLiteDatabase {
  let n = 0;
  return {
    ...connection,
    async execAsync(sql: string) {
      const isMigration = !sql.trimStart().startsWith('PRAGMA') && !/^(BEGIN|COMMIT|ROLLBACK)$/.test(sql.trim());
      if (isMigration && n++ === skip) return;
      await connection.execAsync(sql);
    },
  } as SQLiteDatabase;
}

describe('migrate after an earlier overlapping start lost a migration', () => {
  it('puts back each migration the database is marked past but never got, keeping the data', async () => {
    const reference = openMemoryDb();
    await migrate(reference);
    const expected = await schema(reference);

    for (let skip = 0; skip < LATEST_VERSION; skip++) {
      const connection = openMemoryDb();
      // Later migrations that build on the lost one fail, as they did on every start after it.
      await migrate(losingMigration(connection, skip)).catch(() => {});
      expect(await version(connection)).toBeGreaterThan(skip);
      await migrate(connection);
      expect({ skip, schema: await schema(connection) }).toEqual({ skip, schema: expected });
      expect(await listAthletes(connection)).toHaveLength(1);
    }
  });

  it('keeps rows saved after the lost migration when it puts the migration back', async () => {
    const connection = openMemoryDb();
    await migrate(losingMigration(connection, 9)); // knee_pain never created
    await connection.runAsync("UPDATE athlete SET name = 'Sam' WHERE id = 1");
    await connection.runAsync("INSERT INTO test_session (id, athlete_id, metric_code, started_at) VALUES ('s', 1, 'cmj', '2026-10-01T10:00:00Z')");
    await connection.runAsync("INSERT INTO trial (session_id, value) VALUES ('s', 52.5)");

    await migrate(connection);

    expect(await connection.getAllAsync('SELECT * FROM knee_pain')).toEqual([]);
    expect(await listAthletes(connection)).toEqual([expect.objectContaining({ id: 1, name: 'Sam' })]);
    expect(await listTrials(connection, 's')).toEqual([expect.objectContaining({ value: 52.5 })]);
  });
});

// A migration that only partly ran (its statements committed one by one after an overlapping start ended its
// transaction, then the page closed) can leave e.g. the athlete table without the trial table. Re-running the whole
// migration fails on what is there; the missing statements have to run on their own.
describe('migrate after an earlier start left a migration half done', () => {
  async function without(drop: string): Promise<SQLiteDatabase> {
    const connection = openMemoryDb();
    await migrate(connection);
    await connection.runAsync("UPDATE athlete SET name = 'Sam' WHERE id = 1");
    await connection.execAsync(`PRAGMA foreign_keys = OFF; ${drop}; PRAGMA foreign_keys = ON;`);
    return connection;
  }

  it('creates the missing trial table instead of failing with "no such table: trial", keeping the athletes', async () => {
    const reference = openMemoryDb();
    await migrate(reference);
    const connection = await without('DROP TABLE trial');

    await migrate(connection);

    expect(await schema(connection)).toEqual(await schema(reference));
    expect(await listAthletes(connection)).toEqual([expect.objectContaining({ id: 1, name: 'Sam' })]);
  });

  it('puts back any one table or index that is missing, without adding a second default athlete', async () => {
    const reference = openMemoryDb();
    await migrate(reference);
    const expected = await schema(reference);
    const objects = await reference.getAllAsync<{ type: string; name: string }>(
      "SELECT type, name FROM sqlite_master WHERE type IN ('table', 'index') AND name NOT LIKE 'sqlite_%'",
    );

    for (const o of objects) {
      const connection = await without(`DROP ${o.type.toUpperCase()} "${o.name}"`);
      await migrate(connection);
      expect({ dropped: o.name, schema: await schema(connection) }).toEqual({ dropped: o.name, schema: expected });
      expect({ dropped: o.name, athletes: (await listAthletes(connection)).map((a) => a.name) }).toEqual({
        dropped: o.name,
        athletes: o.name === 'athlete' ? ['我自己'] : ['Sam'],
      });
    }
  });
});
