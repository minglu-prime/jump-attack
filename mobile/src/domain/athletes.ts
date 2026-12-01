import { tr } from '@/i18n';

import { DEMO_NAME } from './demoAthlete';

/** The athlete the first migration creates for the phone's owner. The database keeps this name in every language. */
const DEFAULT_NAME = '我自己';

/** An athlete's name as shown: the default and the sample athlete in the app's language, any other as typed. */
export function athleteName(name: string): string {
  return name === DEFAULT_NAME || name === DEMO_NAME ? tr(name) : name;
}

/** The home screen's hello. "Hi, Me" reads oddly, so the default athlete is just greeted. */
export function greeting(name: string): string {
  return name === DEFAULT_NAME ? tr('你好，我自己') : tr('你好，{name}', { name });
}
