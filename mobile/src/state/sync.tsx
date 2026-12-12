import type { Session, SupabaseClient } from '@supabase/supabase-js';
import { useSQLiteContext } from 'expo-sqlite';
import Storage from 'expo-sqlite/kv-store';
import { createContext, Fragment, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Alert, AppState, Keyboard, Platform } from 'react-native';

import { toISODate } from '@/domain/dates';
import { tr } from '@/i18n';
import { authProblem, getClient, hasStoredSession, isCloudConfigured, markStoredSession } from '@/sync/client';
import { supabaseBackups } from '@/sync/cloud';
import { syncWithCloud, type SyncChoice, type SyncOutcome } from '@/sync/sync';

type Conflict = Extract<SyncOutcome, { kind: 'conflict' }>;

type SyncContextValue = {
  /** Whether a Supabase project is set up in sync/config.ts. */
  configured: boolean;
  email: string | null;
  busy: boolean;
  /** What the last sync did, in words. */
  status: string | null;
  conflict: Conflict | null;
  /** Each resolves to a problem to show, or null. */
  signIn: (email: string, password: string) => Promise<string | null>;
  signUp: (email: string, password: string) => Promise<string | null>;
  signOut: () => Promise<void>;
  syncNow: (choice?: SyncChoice) => Promise<void>;
  /** Call after the database was replaced (a restore), so every screen reads it again. */
  dataReplaced: () => Promise<void>;
  /** Counts restores; everything inside the provider is remounted when it changes. */
  epoch: number;
};

const SyncContext = createContext<SyncContextValue | null>(null);
const SyncEpochContext = createContext<number>(0);

const device = () => (Platform.OS === 'web' ? tr('网页') : Platform.OS === 'ios' ? 'iPhone' : 'Android');

function clock(iso: string): string {
  const d = new Date(iso);
  return `${toISODate(d)} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

const STATUS: Record<'nothing' | 'uploaded' | 'downloaded', string> = { nothing: '已是最新', uploaded: '已备份到云端', downloaded: '已从云端恢复' };

/**
 * Signs in to the person's Supabase account and keeps the local database backed up there: on sign-in,
 * when the app opens and when it goes to the background. Does nothing until sync/config.ts is filled in.
 * After a restore it remounts its children (athletes, navigator, screens) so nothing shows stale data.
 */
export function SyncProvider({ children, remountChildren = true }: { children: ReactNode; remountChildren?: boolean }) {
  const db = useSQLiteContext();
  const configured = isCloudConfigured();
  const [supabase, setSupabase] = useState<SupabaseClient | null>(null);
  const supabaseRef = useRef<SupabaseClient | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [conflict, setConflict] = useState<Conflict | null>(null);
  const [epoch, setEpoch] = useState(0);
  const running = useRef(false);
  const asked = useRef(false);
  const userId = session?.user.id ?? null;

  const ensureClient = useCallback(async (): Promise<SupabaseClient | null> => {
    if (supabaseRef.current) return supabaseRef.current;
    if (!configured) return null;
    const loaded = await getClient();
    if (loaded) {
      supabaseRef.current = loaded;
      setSupabase(loaded);
    }
    return loaded;
  }, [configured]);

  const dataReplaced = useCallback(async () => {
    Keyboard.dismiss();
    setEpoch((e) => e + 1);
  }, []);

  /** One sync for an account; skipped while another is running. */
  const run = useCallback(
    async (uid: string, choice?: SyncChoice) => {
      const client = supabase ?? supabaseRef.current;
      if (!client || running.current) return;
      running.current = true;
      setBusy(true);
      let outcome: SyncOutcome;
      try {
        outcome = await syncWithCloud(db, supabaseBackups(client, uid), Storage, uid, device(), choice);
      } catch (e) {
        console.error('Cloud sync failed:', e);
        setStatus(tr('出错了：{message}', { message: e instanceof Error ? e.message : String(e) }));
        return;
      } finally {
        running.current = false;
        setBusy(false);
      }
      const now = clock(new Date().toISOString());
      if (outcome.kind === 'conflict') {
        setStatus(tr('手机和云端的数据不一样，选一份保留'));
        setConflict(outcome);
        return;
      }
      setConflict(null);
      setStatus(outcome.kind === 'failed' ? outcome.problem : `${tr(STATUS[outcome.kind])} · ${now}`);
      if (outcome.kind === 'downloaded') {
        try {
          await dataReplaced();
        } catch (e) {
          console.error('Could not refresh after cloud restore:', e);
        }
      }
    },
    [db, supabase, dataReplaced],
  );

  const syncNow = useCallback(
    async (choice?: SyncChoice) => {
      if (userId) await run(userId, choice);
    },
    [userId, run],
  );

  // Ask once per conflict, not again on every app switch while it stays open.
  useEffect(() => {
    if (!conflict) asked.current = false;
    else if (!asked.current) {
      asked.current = true;
      askWhichToKeep(conflict, (c) => void syncNow(c));
    }
  }, [conflict, syncNow]);

  // Only load the Supabase SDK on cold start if this device already has a stored session.
  useEffect(() => {
    if (!configured) return;
    let cancelled = false;
    void hasStoredSession()
      .then((stored) => {
        if (!stored || cancelled) return;
        return ensureClient();
      })
      .catch((e) => {
        console.error('Could not initialize cloud sync client:', e);
      });
    return () => {
      cancelled = true;
    };
  }, [configured, ensureClient]);

  // Fires with the stored session when the app opens, and on every sign-in: both start a sync.
  useEffect(() => {
    if (!supabase) return;
    const { data } = supabase.auth.onAuthStateChange((event, s) => {
      setSession(s);
      if (event === 'SIGNED_OUT') void markStoredSession(false);
      else if (s) void markStoredSession(true);
      // Deferred: Supabase calls made inside this callback wait on the auth lock it holds.
      if (s && (event === 'INITIAL_SESSION' || event === 'SIGNED_IN')) setTimeout(() => void run(s.user.id), 0);
    });
    return () => data.subscription.unsubscribe();
  }, [supabase, run]);

  useEffect(() => {
    if (!supabase) return;
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        supabase.auth.startAutoRefresh();
        void syncNow();
      } else {
        supabase.auth.stopAutoRefresh();
        if (state === 'background') void syncNow();
      }
    });
    return () => sub.remove();
  }, [supabase, syncNow]);

  const value = useMemo<SyncContextValue>(() => {
    const auth = async (fn: 'signInWithPassword' | 'signUp', email: string, password: string) => {
      if (!configured) return tr('云端还没设置好。');
      try {
        const client = await ensureClient();
        if (!client) return tr('云端还没设置好。');
        const { data, error } = await client.auth[fn]({ email: email.trim(), password });
        if (error) return authProblem(error.message);
        if (!data.session) return tr('注册好了，去邮箱点一下确认链接，再回来登录。');
        await markStoredSession(true);
        return null;
      } catch (e) {
        return authProblem(e instanceof Error ? e.message : String(e));
      }
    };
    return {
      configured,
      email: session?.user.email ?? null,
      busy,
      status,
      conflict,
      signIn: (email, password) => auth('signInWithPassword', email, password),
      signUp: (email, password) => auth('signUp', email, password),
      signOut: async () => {
        try {
          const client = supabaseRef.current ?? (configured ? await ensureClient() : null);
          const res = await client?.auth.signOut();
          if (res?.error) {
            const problem = authProblem(res.error.message);
            setStatus(problem);
            Alert.alert(tr('出错了'), problem);
            return;
          }
          await markStoredSession(false);
          setStatus(null);
          setConflict(null);
        } catch (e) {
          console.error('Sign out failed:', e);
          const problem = authProblem(e instanceof Error ? e.message : String(e));
          setStatus(problem);
          Alert.alert(tr('出错了'), problem);
        }
      },
      syncNow,
      dataReplaced,
      epoch,
    };
  }, [configured, ensureClient, session, busy, status, conflict, syncNow, dataReplaced, epoch]);

  return (
    <SyncEpochContext.Provider value={epoch}>
      <SyncContext.Provider value={value}>
        {remountChildren ? <Fragment key={epoch}>{children}</Fragment> : children}
      </SyncContext.Provider>
    </SyncEpochContext.Provider>
  );
}

export function askWhichToKeep(c: Conflict, choose: (choice: SyncChoice) => void) {
  Alert.alert(
    tr('手机和云端的数据不一样'),
    tr('手机上：{phone}\n云端（{p}）：{cloud}\n\n选一份保留，另一份会被它替换。云端以前每天的备份都还在。', { phone: c.phone, p: c.cloudAt ? clock(c.cloudAt) : tr('较早'), cloud: c.cloud }),
    [
      { text: tr('以后再说'), style: 'cancel' },
      { text: tr('用手机上的'), onPress: () => choose('phone') },
      { text: tr('用云端的'), onPress: () => choose('cloud') },
    ],
  );
}

export function useSync(): SyncContextValue {
  const ctx = useContext(SyncContext);
  if (!ctx) throw new Error('useSync must be used inside SyncProvider');
  return ctx;
}

/** Optional read for screens that may be rendered in isolation without SyncProvider (e.g. unit tests). */
export function useOptionalSync(): SyncContextValue | null {
  return useContext(SyncContext);
}

/** Counts full database restores only, so layouts and providers do not re-render when sync busy/status changes. */
export function useSyncEpoch(): number {
  return useContext(SyncEpochContext);
}
