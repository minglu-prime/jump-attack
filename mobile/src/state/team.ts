import type { SQLiteDatabase } from 'expo-sqlite';

import { listMetricResults, type Athlete } from '@/db/repo';
import { APPROACH_TOUCH } from '@/domain/metrics';
import { teamBoard, type TeamRow } from '@/domain/team';

import { cachedDiagnosis, getCached } from './dbCache';

/** The coach's board: every athlete on the phone, closest to their dunk line first. */
export async function loadTeam(db: SQLiteDatabase, athletes: Athlete[], syncEpoch = 0): Promise<TeamRow[]> {
  const entries = await Promise.all(
    athletes.map(async (a) => {
      const [diagnosis, touches] = await Promise.all([
        cachedDiagnosis(db, a, syncEpoch),
        getCached(db, `metric:${a.id}:${APPROACH_TOUCH.code}`, syncEpoch, () => listMetricResults(db, a.id, APPROACH_TOUCH)),
      ]);
      return {
        id: a.id,
        name: a.name,
        diagnosis,
        touches: touches.map((r) => ({ at: r.started_at, value: r.best })),
      };
    }),
  );
  return teamBoard(entries);
}
