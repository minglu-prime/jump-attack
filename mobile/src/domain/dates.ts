import { getLang, tr, type Lang } from '@/i18n';

/** A calendar day as `YYYY-MM-DD`. Training is planned by local day, not by instant. */
export type ISODate = string;

const DAY_MS = 24 * 60 * 60 * 1000;
/** Inclusive UTC ms bounds for 4-digit ISO calendar years (`0000-01-01` .. `9999-12-31`). */
const MIN_ISO_MS = -62167219200000;
const MAX_ISO_MS = 253402214400000;

function utc(date: ISODate): number {
  const parts = date.split('-');
  if (parts.length !== 3) return NaN;
  const y = Number(parts[0]);
  const m = Number(parts[1]);
  const d = Number(parts[2]);
  if (!Number.isFinite(y) || !Number.isFinite(m) || !Number.isFinite(d)) return NaN;
  return Date.UTC(y, m - 1, d);
}

function format(ms: number): ISODate {
  if (!Number.isFinite(ms) || ms < MIN_ISO_MS || ms > MAX_ISO_MS) return '';
  const dt = new Date(ms);
  if (!Number.isFinite(dt.getTime())) return '';
  return dt.toISOString().slice(0, 10);
}

/** The local calendar day of an instant. */
export function toISODate(d: Date): ISODate {
  if (!Number.isFinite(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function addDays(date: ISODate, n: number): ISODate {
  if (!Number.isFinite(n)) return '';
  const base = utc(date);
  if (!Number.isFinite(base)) return '';
  return format(base + n * DAY_MS);
}

/** Whole days from `a` to `b` (negative when `b` is earlier). */
export function daysBetween(a: ISODate, b: ISODate): number {
  const ua = utc(a);
  const ub = utc(b);
  if (!Number.isFinite(ua) || !Number.isFinite(ub)) return NaN;
  return Math.round((ub - ua) / DAY_MS);
}

/** 1 = Monday … 7 = Sunday. */
export function weekday(date: ISODate): number {
  return ((new Date(utc(date)).getUTCDay() + 6) % 7) + 1;
}

export function mondayOf(date: ISODate): ISODate {
  return addDays(date, 1 - weekday(date));
}

// i18n-ignore: the Chinese column of WEEKDAYS, which the tests read.
export const WEEKDAY_NAMES = ['一', '二', '三', '四', '五', '六', '日'];

const WEEKDAYS: Record<Lang, string[]> = {
  zh: WEEKDAY_NAMES,
  en: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'],
  de: ['Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa', 'So'],
};

/** Short weekday names, Monday first, in the current language. */
export function weekdayNames(): string[] {
  return WEEKDAYS[getLang()];
}

/** e.g. "10/20 周一". */
export function shortDate(date: ISODate): string {
  const [, m, d] = date.split('-').map(Number);
  return tr('{m}/{d} 周{day}', { m, d, day: weekdayNames()[weekday(date) - 1] });
}
