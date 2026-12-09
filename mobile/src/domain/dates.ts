import { getLang, tr, type Lang } from '@/i18n';

/** A calendar day as `YYYY-MM-DD`. Training is planned by local day, not by instant. */
export type ISODate = string;

/** Inclusive day-number bounds (days since 1970-01-01) for 4-digit ISO years `0000-01-01` .. `9999-12-31`. */
const MIN_ISO_DAY = -719528;
const MAX_ISO_DAY = 2932896;

/** Fast ASCII comparator for ISO `YYYY-MM-DD` strings, avoiding ICU `localeCompare`. */
export function compareISODate(a: ISODate, b: ISODate): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Howard Hinnant's civil-to-days: whole days since 1970-01-01 (proleptic Gregorian). */
function daysFromCivil(year: number, month: number, day: number): number {
  let y = year;
  let m = month;
  if (m < 1 || m > 12) {
    const q = Math.floor((m - 1) / 12);
    y += q;
    m -= q * 12;
  }
  const yAdj = m <= 2 ? y - 1 : y;
  const era = Math.floor(yAdj / 400);
  const yoe = yAdj - era * 400;
  const doy = Math.floor((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + day - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

/** Parses `YYYY-MM-DD` into an integer day number since 1970-01-01, or `NaN` if malformed. */
export function dateToDayNum(date: ISODate): number {
  if (date.length === 10 && date.charCodeAt(4) === 45 && date.charCodeAt(7) === 45) {
    const c0 = date.charCodeAt(0) - 48;
    const c1 = date.charCodeAt(1) - 48;
    const c2 = date.charCodeAt(2) - 48;
    const c3 = date.charCodeAt(3) - 48;
    const c5 = date.charCodeAt(5) - 48;
    const c6 = date.charCodeAt(6) - 48;
    const c8 = date.charCodeAt(8) - 48;
    const c9 = date.charCodeAt(9) - 48;
    if (
      (c0 | c1 | c2 | c3 | c5 | c6 | c8 | c9) >= 0 &&
      c0 <= 9 &&
      c1 <= 9 &&
      c2 <= 9 &&
      c3 <= 9 &&
      c5 <= 9 &&
      c6 <= 9 &&
      c8 <= 9 &&
      c9 <= 9
    ) {
      return daysFromCivil(c0 * 1000 + c1 * 100 + c2 * 10 + c3, c5 * 10 + c6, c8 * 10 + c9);
    }
    return NaN;
  }
  const parts = date.split('-');
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) return NaN;
  const y = Number(parts[0]);
  const m = Number(parts[1]);
  const d = Number(parts[2]);
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return NaN;
  return daysFromCivil(y, m, d);
}

const pad2 = (n: number) => (n < 10 ? `0${n}` : `${n}`);
const pad4 = (n: number) => (n < 10 ? `000${n}` : n < 100 ? `00${n}` : n < 1000 ? `0${n}` : `${n}`);

/** Howard Hinnant's days-to-civil: formats a day number since 1970-01-01 as `YYYY-MM-DD`, or `''` if out of bounds. */
export function dayNumToDate(z: number): ISODate {
  if (!Number.isFinite(z)) return '';
  const day = Math.floor(z);
  if (day < MIN_ISO_DAY || day > MAX_ISO_DAY) return '';
  const zz = day + 719468;
  const era = Math.floor(zz / 146097);
  const doe = zz - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const y = yoe + era * 400;
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp + (mp < 10 ? 3 : -9);
  const year = y + (m <= 2 ? 1 : 0);
  if (year < 0 || year > 9999) return '';
  return `${pad4(year)}-${pad2(m)}-${pad2(d)}`;
}

/** The local calendar day of an instant. */
export function toISODate(d: Date): ISODate {
  if (!Number.isFinite(d.getTime())) return '';
  return `${pad4(d.getFullYear())}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function addDays(date: ISODate, n: number): ISODate {
  if (!Number.isFinite(n)) return '';
  const base = dateToDayNum(date);
  if (!Number.isFinite(base)) return '';
  return dayNumToDate(base + n);
}

/** Whole days from `a` to `b` (negative when `b` is earlier). */
export function daysBetween(a: ISODate, b: ISODate): number {
  const da = dateToDayNum(a);
  const db = dateToDayNum(b);
  if (!Number.isFinite(da) || !Number.isFinite(db)) return NaN;
  return db - da;
}

/** 1 = Monday … 7 = Sunday. */
export function weekday(date: ISODate): number {
  const z = dateToDayNum(date);
  // 1970-01-01 (z = 0) was Thursday (4).
  return ((((z + 3) % 7) + 7) % 7) + 1;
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
