import Storage from 'expo-sqlite/kv-store';

import { tr } from '@/i18n';

const API_KEY_STORAGE = 'gemini-api-key';
const VISION_CONSENT_STORAGE = 'gemini-vision-consent';

/** Reads the user's own Gemini API key kept locally on this device (never synced to Supabase or exported in backups). */
export async function getGeminiKey(): Promise<string | null> {
  const v = await Storage.getItem(API_KEY_STORAGE);
  return v && v.trim() ? v.trim() : null;
}

export async function setGeminiKey(key: string | null): Promise<void> {
  if (key && key.trim()) await Storage.setItem(API_KEY_STORAGE, key.trim());
  else await Storage.removeItem(API_KEY_STORAGE);
}

/** Masks an API key for display so bystanders cannot read the full secret off the screen. */
export function maskGeminiKey(key: string): string {
  if (key.length <= 10) return '••••••••';
  return `${key.slice(0, 6)}••••${key.slice(-4)}`;
}

export async function hasVisionConsent(): Promise<boolean> {
  return (await Storage.getItem(VISION_CONSENT_STORAGE)) === 'yes';
}

export async function setVisionConsent(agreed: boolean): Promise<void> {
  if (agreed) await Storage.setItem(VISION_CONSENT_STORAGE, 'yes');
  else await Storage.removeItem(VISION_CONSENT_STORAGE);
}

export const VISION_CONSENT_TITLE = '发送截图识读';
const VISION_CONSENT_LINES = [
  'Jump Attack 会把你选中的这一张截图通过你自己的 API Key 发给 Google Gemini，用来识读恢复指标或杠铃测速读数。',
  '· 请求开启无状态模式（store: false），不留存会话记录；App 也不另存图片副本。',
  '· API Key 只保存在这台设备上，不会随云端备份或导出文件传走。',
  '· 识读出的数字只会填进表单，由你核对后点保存才计入记录。',
  '· 可以随时在「我的 → AI 截图识读」撤回同意或删除 Key。',
];

export function visionConsentText(): string {
  return VISION_CONSENT_LINES.map((line) => tr(line)).join('\n');
}
