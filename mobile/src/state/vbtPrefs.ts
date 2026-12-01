import Storage from 'expo-sqlite/kv-store';

import { PLATE_CM, validPlateCm } from '@/domain/barPath';

const AUTO_EXPORT_KEY = 'vbt-auto-export-video';
const PLATE_CM_KEY = 'vbt-plate-cm';

/** Whether saving a tracked VBT set automatically exports its trajectory video to the phone's gallery. */
export async function getAutoExportVbt(): Promise<boolean> {
  return (await Storage.getItem(AUTO_EXPORT_KEY)) === 'yes';
}

export async function setAutoExportVbt(enabled: boolean): Promise<void> {
  await Storage.setItem(AUTO_EXPORT_KEY, enabled ? 'yes' : 'no');
}

/** Last chosen physical plate diameter (cm), defaulting to 45 cm. */
export async function getLastPlateCm(): Promise<number> {
  const raw = await Storage.getItem(PLATE_CM_KEY);
  const n = raw != null ? Number(raw) : NaN;
  return Number.isFinite(n) ? validPlateCm(n) : PLATE_CM;
}

export async function setLastPlateCm(cm: number): Promise<void> {
  await Storage.setItem(PLATE_CM_KEY, String(validPlateCm(cm)));
}
