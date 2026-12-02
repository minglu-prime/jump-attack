import { useSQLiteContext } from 'expo-sqlite';
import { useEffect, useState, type ReactNode } from 'react';

import { enterDemoMode } from '@/state/demoMode';
import { isDemoLinkPending, markDemoLink, stripDemoQuery, urlWantsDemo } from '@/web/demoQuery';

/**
 * When the page was opened with `?demo=1`, inserts the sample athlete before the screens read who is
 * selected. Mounted only once this page holds the database, which is after the isolation reload.
 */
export function DemoGate({ children }: { children: ReactNode }) {
  const db = useSQLiteContext();
  const [ready, setReady] = useState(() => !urlWantsDemo() && !isDemoLinkPending());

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
        if (alive) setReady(true);
      });
    return () => {
      alive = false;
    };
  }, [db, ready]);

  if (!ready) return null;
  return children;
}
