import { useSQLiteContext } from 'expo-sqlite';
import { useEffect, useState, type ReactNode } from 'react';

import { enterDemoMode } from '@/state/demoMode';
import { useOptionalSync } from '@/state/sync';
import { isDemoLinkPending, markDemoLink, stripDemoQuery, urlWantsDemo } from '@/web/demoQuery';

/**
 * When the page was opened with `?demo=1`, inserts the sample athlete before the screens read who is
 * selected. Mounted only once this page holds the database, which is after the isolation reload.
 */
export function DemoGate({ children }: { children: ReactNode }) {
  const db = useSQLiteContext();
  const epoch = useOptionalSync()?.epoch ?? 0;
  const [doneEpoch, setDoneEpoch] = useState<number | null>(() => (!urlWantsDemo() && !isDemoLinkPending() ? epoch : null));
  const ready = doneEpoch === epoch || (epoch > 0 && !isDemoLinkPending());

  useEffect(() => {
    if (ready) return;
    let alive = true;
    enterDemoMode(db)
      .then(() => {
        markDemoLink();
        stripDemoQuery();
      })
      .catch((e) => {
        console.error('Could not open the sample athlete:', e);
      })
      .finally(() => {
        if (alive) setDoneEpoch(epoch);
      });
    return () => {
      alive = false;
    };
  }, [db, epoch, ready]);

  if (!ready) return null;
  return children;
}
