import type { SupabaseClient } from '@supabase/supabase-js';
import Storage from 'expo-sqlite/kv-store';

import { cloudConfigured, SUPABASE_KEY, SUPABASE_URL } from './config';

import { tr } from '@/i18n';

const SESSION_HINT_KEY = 'sync.hasSession';

let client: SupabaseClient | null = null;
let pending: Promise<SupabaseClient | null> | null = null;

function supabaseStorageKey(): string | null {
  if (!cloudConfigured) return null;
  try {
    const ref = new URL(SUPABASE_URL).hostname.split('.')[0];
    return ref ? `sb-${ref}-auth-token` : null;
  } catch (e) {
    console.warn('Could not derive Supabase storage key:', e);
    return null;
  }
}

/** Whether a Supabase project is configured in sync/config.ts (zero SDK load). */
export function isCloudConfigured(): boolean {
  return cloudConfigured;
}

/** Lightweight kv-store check so offline / signed-out cold starts skip loading the Supabase SDK. */
export async function hasStoredSession(): Promise<boolean> {
  if (!cloudConfigured) return false;
  try {
    if ((await Storage.getItem(SESSION_HINT_KEY)) === '1') return true;
    const key = supabaseStorageKey();
    if (key && (await Storage.getItem(key)) != null) return true;
  } catch (e) {
    console.warn('Could not check stored sync session:', e);
  }
  return false;
}

export async function markStoredSession(signedIn: boolean): Promise<void> {
  try {
    if (signedIn) await Storage.setItem(SESSION_HINT_KEY, '1');
    else await Storage.removeItem(SESSION_HINT_KEY);
  } catch (e) {
    console.warn('Could not update stored sync session marker:', e);
  }
}

/** The app's Supabase client, dynamically imported on first actual cloud use and cached as a singleton. */
export async function getClient(): Promise<SupabaseClient | null> {
  if (!cloudConfigured) return null;
  if (client) return client;
  pending ??= import('@supabase/supabase-js')
    .then(({ createClient }) => {
      client ??= createClient(SUPABASE_URL, SUPABASE_KEY, {
        auth: { storage: Storage, persistSession: true, autoRefreshToken: true, detectSessionInUrl: false },
      });
      return client;
    })
    .catch((e) => {
      pending = null;
      throw e;
    });
  return pending;
}

/** Supabase's English auth errors, in the words the rest of the app uses. */
export function authProblem(message: string): string {
  if (/invalid login credentials/i.test(message)) return tr('邮箱或密码不对；第一次用请点右边的「注册」。');
  if (/already registered|already exists/i.test(message)) return tr('这个邮箱已经注册过了，直接登录。');
  if (/password.*(at least|short|characters)/i.test(message)) return tr('密码至少 6 位。');
  if (/email.*not confirmed/i.test(message)) return tr('邮箱还没确认：去邮箱点一下确认链接，再回来登录。');
  if (/valid email|invalid.*email/i.test(message)) return tr('邮箱格式不对。');
  if (/rate limit|too many/i.test(message)) return tr('尝试太频繁，过几分钟再试。');
  if (/network|fetch/i.test(message)) return tr('连不上云端，检查网络后再试。');
  return tr('登录失败：{message}', { message });
}
