import type { SQLiteDatabase } from 'expo-sqlite';

/**
 * Each entry upgrades the schema by one version; `PRAGMA user_version` records how far a device has got.
 * Never edit a shipped migration, append a new one. Use only CREATE TABLE, CREATE INDEX, ALTER TABLE … ADD COLUMN and
 * INSERT, and no ';' or '--' inside strings, so a start can tell which statements a database is missing (see repair).
 */
const MIGRATIONS: string[] = [
  `
  CREATE TABLE athlete (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    body_mass_kg REAL,
    standing_reach_cm REAL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  );

  -- One visit to a test (e.g. three CMJ attempts in a row).
  CREATE TABLE test_session (
    id TEXT PRIMARY KEY NOT NULL,
    athlete_id INTEGER NOT NULL REFERENCES athlete(id) ON DELETE CASCADE,
    metric_code TEXT NOT NULL,
    started_at TEXT NOT NULL
  );
  CREATE INDEX test_session_athlete_metric ON test_session(athlete_id, metric_code, started_at);

  -- A single attempt. Raw frame marks are kept so results can be recomputed if the formula changes.
  CREATE TABLE trial (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL REFERENCES test_session(id) ON DELETE CASCADE,
    value REAL NOT NULL,
    flight_ms REAL,
    fps REAL,
    takeoff_frame INTEGER,
    landing_frame INTEGER,
    video_uri TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  );
  CREATE INDEX trial_session ON trial(session_id);

  INSERT INTO athlete (name) VALUES ('我自己');
  `,
  `
  -- A training plan built from a template in src/domain/templates.ts. An athlete has at most one without ended_at.
  CREATE TABLE plan (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    athlete_id INTEGER NOT NULL REFERENCES athlete(id) ON DELETE CASCADE,
    template_code TEXT NOT NULL,
    start_date TEXT NOT NULL,
    weekdays TEXT NOT NULL, -- JSON array, 1 = Monday
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    ended_at TEXT
  );
  CREATE INDEX plan_athlete ON plan(athlete_id, ended_at);

  -- A planned day the athlete started. Readiness and the adjustments it caused are frozen at the start.
  CREATE TABLE workout (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    plan_id INTEGER NOT NULL REFERENCES plan(id) ON DELETE CASCADE,
    date TEXT NOT NULL,
    session_code TEXT NOT NULL,
    readiness TEXT NOT NULL DEFAULT 'unknown',
    cmj_drop REAL,
    adjustments TEXT NOT NULL DEFAULT '[]', -- JSON array of {code, name, change}
    started_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    finished_at TEXT,
    UNIQUE (plan_id, date)
  );

  CREATE TABLE set_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    workout_id INTEGER NOT NULL REFERENCES workout(id) ON DELETE CASCADE,
    exercise_code TEXT NOT NULL,
    set_no INTEGER NOT NULL,
    reps INTEGER NOT NULL,
    load_kg REAL,
    rpe REAL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    UNIQUE (workout_id, exercise_code, set_no)
  );
  `,
  `
  -- Barbell load for VBT sets; detail is a JSON object for per-test extras (e.g. {"source":"manual"}, {"rom_cm":55}).
  ALTER TABLE trial ADD COLUMN load_kg REAL;
  ALTER TABLE trial ADD COLUMN detail TEXT;

  -- Start days of deload weeks inserted after repeated fatigue (JSON array), and why a workout was cut.
  ALTER TABLE plan ADD COLUMN deloads TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE workout ADD COLUMN reason TEXT;
  `,
  `
  -- For the squat-jump force-velocity profile: leg length (greater trochanter to tiptoe, standing on toes) and
  -- trochanter height in the 90° start position. Their difference is the push-off distance.
  ALTER TABLE athlete ADD COLUMN leg_length_cm REAL;
  ALTER TABLE athlete ADD COLUMN squat_height_cm REAL;
  `,
  `
  -- The dunk goal: rim height and how far above it the hand has to reach. Null means 305 cm and 15 cm.
  ALTER TABLE athlete ADD COLUMN rim_height_cm REAL;
  ALTER TABLE athlete ADD COLUMN dunk_clearance_cm REAL;
  `,
  `
  -- Block plans: the training blocks in order (JSON array of {start, type, ...}, see PlanBlock in domain/plan.ts).
  ALTER TABLE plan ADD COLUMN blocks TEXT NOT NULL DEFAULT '[]';
  `,
  `
  -- Mean velocity of a logged set's fastest rep (m/s), when the athlete measured it.
  ALTER TABLE set_log ADD COLUMN mean_velocity REAL;
  `,
  `
  -- Real dunk attempts: the rim height and ball used, and whether it went in, hit the rim, or fell short.
  CREATE TABLE dunk_attempt (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    athlete_id INTEGER NOT NULL REFERENCES athlete(id) ON DELETE CASCADE,
    at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    rim_cm REAL NOT NULL,
    ball TEXT NOT NULL CHECK (ball IN ('basketball', 'volleyball')),
    outcome TEXT NOT NULL CHECK (outcome IN ('made', 'rim', 'short'))
  );
  CREATE INDEX dunk_attempt_athlete ON dunk_attempt (athlete_id, at);
  `,
  `
  -- The day the dunk goal is due (YYYY-MM-DD): the plan tapers before it and makes it the dunk test day. Null: none set.
  ALTER TABLE athlete ADD COLUMN goal_date TEXT;
  `,
  `
  -- Knee pain, 0 (none) to 10: the worst during a day's training ('session') and on waking ('morning'), one of each a day.
  CREATE TABLE knee_pain (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    athlete_id INTEGER NOT NULL REFERENCES athlete(id) ON DELETE CASCADE,
    date TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('session', 'morning')),
    score INTEGER NOT NULL CHECK (score BETWEEN 0 AND 10),
    UNIQUE (athlete_id, date, kind)
  );
  `,
  `
  -- Session RPE (0–10) and minutes, given after a workout: their product is the session's training load.
  ALTER TABLE workout ADD COLUMN session_rpe REAL;
  ALTER TABLE workout ADD COLUMN duration_min REAL;
  `,
  `
  -- A filmed dunk attempt: its take-off analysis (a technique trial, which may be deleted on its own) and its video.
  ALTER TABLE dunk_attempt ADD COLUMN trial_id INTEGER REFERENCES trial(id) ON DELETE SET NULL;
  ALTER TABLE dunk_attempt ADD COLUMN video_uri TEXT;
  `,
  `
  -- Links a workout set to a tracked VBT trial so its bar-path video can be replayed or exported from the workout log.
  ALTER TABLE set_log ADD COLUMN trial_id INTEGER REFERENCES trial(id) ON DELETE SET NULL;
  `,
  `
  -- Sample athletes are local-only. Export, backup hash and cloud sync leave is_demo = 1 rows out.
  ALTER TABLE athlete ADD COLUMN is_demo INTEGER NOT NULL DEFAULT 0;
  `,
  `
  -- Planned exercise code to the alternate logged today (JSON object). Empty until a floor swap.
  ALTER TABLE workout ADD COLUMN swaps TEXT NOT NULL DEFAULT '{}';
  `,
  `
  -- Covering index for top-3 / CMJ window queries and local-only sync revision tracking (excluded from backups).
  CREATE INDEX IF NOT EXISTS trial_session_value ON trial(session_id, value DESC, flight_ms);
  CREATE TABLE IF NOT EXISTS _local_sync_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    dirty_rev INTEGER NOT NULL DEFAULT 0,
    synced_rev INTEGER NOT NULL DEFAULT -1,
    last_hash TEXT
  );
  `,
  `
  -- Packed VBT bar-path trajectories stored separately so summary queries never parse 20-50 KB blobs.
  CREATE TABLE IF NOT EXISTS trial_track (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    trial_id INTEGER NOT NULL UNIQUE REFERENCES trial(id) ON DELETE CASCADE,
    data TEXT NOT NULL
  );
  `,
];

/**
 * Upgrades in progress, by database file. On the web every SQLiteDatabase opened on a file shares one SQLite
 * connection, so a second start while the first is still upgrading (the provider mounting again) would BEGIN inside
 * the first one's transaction, roll it back and make its COMMIT fail with "cannot commit - no transaction is active".
 * Starts on the same file therefore wait for each other; the later one then finds the schema up to date.
 */
const upgrading = new Map<unknown, Promise<void>>();

export function migrate(db: SQLiteDatabase): Promise<void> {
  const key = db.databasePath ?? db;
  const run = (upgrading.get(key) ?? Promise.resolve()).catch(() => {}).then(() => upgrade(db));
  upgrading.set(key, run);
  const done = () => {
    if (upgrading.get(key) === run) upgrading.delete(key);
  };
  run.then(done, done);
  return run;
}

async function upgrade(db: SQLiteDatabase): Promise<void> {
  // A start that failed earlier can leave the shared connection inside its transaction. Nothing in it was committed,
  // and nothing else uses the database before the upgrade, so ending it loses no data.
  if (await db.isInTransactionAsync()) await db.execAsync('ROLLBACK');
  await db.execAsync(
    'PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -16000;',
  );
  const row = await db.getFirstAsync<{ user_version: number }>('PRAGMA user_version');
  let version = row?.user_version ?? 0;
  await repair(db, Math.min(version, MIGRATIONS.length));
  while (version < MIGRATIONS.length) {
    await db.withTransactionAsync(async () => {
      await db.execAsync(MIGRATIONS[version]);
      await db.execAsync(`PRAGMA user_version = ${version + 1}`);
    });
    version += 1;
  }
}

/**
 * Before upgrades were queued, two overlapping starts could roll back a migration while user_version still moved past
 * it, or leave one half done (its statements committed one at a time after the transaction ended, then the page
 * closed), so every later start failed, e.g. with "no such table: trial". Runs again each statement of the first
 * `applied` migrations that the database is missing. Nothing that is there is touched, so no record is lost.
 */
async function repair(db: SQLiteDatabase, applied: number): Promise<void> {
  if (applied <= 0) return;
  // Read every table, index and column in one round trip instead of ~30+ serial PRAGMA/sqlite_master queries.
  const rows = await db.getAllAsync<{ type: string; name: string; col: string | null }>(
    `SELECT type, name, NULL AS col
     FROM sqlite_master
     WHERE type IN ('table', 'index') AND name NOT LIKE 'sqlite_%'
     UNION ALL
     SELECT 'column' AS type, m.name AS name, p.name AS col
     FROM sqlite_master m
     JOIN pragma_table_info(m.name) p
     WHERE m.type = 'table' AND m.name NOT LIKE 'sqlite_%'`,
  );
  const tables = new Set<string>();
  const indexes = new Set<string>();
  const columns = new Map<string, Set<string>>();
  for (const r of rows) {
    if (r.type === 'table') tables.add(r.name);
    else if (r.type === 'index') indexes.add(r.name);
    else if (r.type === 'column' && r.col != null) {
      let set = columns.get(r.name);
      if (!set) {
        set = new Set<string>();
        columns.set(r.name, set);
      }
      set.add(r.col);
    }
  }

  for (let i = 0; i < applied; i++) {
    const created = new Set<string>();
    const todo: string[] = [];
    for (const statement of statements(MIGRATIONS[i])) {
      const table = /^CREATE TABLE (?:IF NOT EXISTS )?(\w+)/i.exec(statement)?.[1];
      const index = /^CREATE (?:UNIQUE )?INDEX (?:IF NOT EXISTS )?(\w+)/i.exec(statement)?.[1];
      const column = /^ALTER TABLE (\w+) ADD COLUMN (\w+)/i.exec(statement);
      const insert = /^INSERT INTO (\w+)/i.exec(statement)?.[1];
      let missing: boolean;
      if (table) missing = !tables.has(table);
      else if (index) missing = !indexes.has(index);
      else if (column) missing = !(columns.get(column[1])?.has(column[2]) ?? false);
      // Default rows go in only with the table they belong to, never next to the person's own.
      else if (insert) missing = created.has(insert);
      else throw new Error(`migrations.ts can't check this statement: ${statement.slice(0, 60)}`);
      if (!missing) continue;
      if (table) {
        created.add(table);
        tables.add(table);
      } else if (index) {
        indexes.add(index);
      } else if (column) {
        let set = columns.get(column[1]);
        if (!set) {
          set = new Set<string>();
          columns.set(column[1], set);
        }
        set.add(column[2]);
      }
      todo.push(statement);
    }
    if (todo.length === 0) continue;
    await db.withTransactionAsync(async () => {
      for (const statement of todo) await db.execAsync(statement);
    });
  }
}

/** A migration's statements, comments dropped. */
function statements(sql: string): string[] {
  return sql
    .replace(/--[^\n]*/g, '')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
}

export const LATEST_VERSION = MIGRATIONS.length;
