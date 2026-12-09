import type { SQLiteDatabase } from 'expo-sqlite';

import { addDays, toISODate, type ISODate } from '@/domain/dates';
import { METRICS } from '@/domain/metrics';
import type { PainEntry } from '@/domain/pain';

import { withWriteTx } from './lock';

const JUMP_CODES = METRICS.filter((m) => m.category === 'jump').map((m) => m.code);

export async function listPain(db: SQLiteDatabase, athleteId: number): Promise<PainEntry[]> {
  return db.getAllAsync<PainEntry>('SELECT date, kind, score FROM knee_pain WHERE athlete_id = ? ORDER BY date, kind DESC', athleteId);
}

/** Records a score; tapping again the same day replaces it. */
export async function setPain(db: SQLiteDatabase, athleteId: number, e: PainEntry): Promise<void> {
  await withWriteTx(db, async () => {
    await db.runAsync(
      'INSERT INTO knee_pain (athlete_id, date, kind, score) VALUES (?, ?, ?, ?) ON CONFLICT (athlete_id, date, kind) DO UPDATE SET score = excluded.score',
      athleteId,
      e.date,
      e.kind,
      e.score,
    );
  });
}

/**
 * Attempts at jump tests on a local day, one ground contact each: test days count towards the jump volume too.
 * Queries only a ±1 day UTC window around `date` (covering UTC-12..UTC+14) so the composite index on
 * `test_session(athlete_id, metric_code, started_at)` avoids scanning multi-year history.
 */
export async function listTestJumps(db: SQLiteDatabase, athleteId: number, date: ISODate): Promise<number> {
  const startUtc = `${addDays(date, -1)}T00:00:00.000Z`;
  const endUtc = `${addDays(date, 2)}T00:00:00.000Z`;
  const rows = await db.getAllAsync<{ started_at: string; n: number }>(
    `SELECT s.started_at, COUNT(t.id) AS n
     FROM test_session s JOIN trial t ON t.session_id = s.id
     WHERE s.athlete_id = ?
       AND s.metric_code IN (${JUMP_CODES.map(() => '?').join(', ')})
       AND s.started_at >= ? AND s.started_at < ?
     GROUP BY s.id`,
    athleteId,
    ...JUMP_CODES,
    startUtc,
    endUtc,
  );
  let total = 0;
  for (const r of rows) {
    if (toISODate(new Date(r.started_at)) === date) total += r.n;
  }
  return total;
}
