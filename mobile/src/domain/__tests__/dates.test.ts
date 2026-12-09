import { addDays, daysBetween, mondayOf, shortDate, toISODate, weekday } from '../dates';

describe('dates', () => {
  it('formats the local calendar day', () => {
    expect(toISODate(new Date(2026, 9, 19, 23, 30))).toBe('2026-10-19');
  });

  it('adds days across month and year ends', () => {
    expect(addDays('2026-10-31', 1)).toBe('2026-11-01');
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
  });

  it('counts days between dates', () => {
    expect(daysBetween('2026-10-19', '2026-10-26')).toBe(7);
    expect(daysBetween('2026-10-26', '2026-10-19')).toBe(-7);
  });

  it('numbers weekdays from Monday', () => {
    expect(weekday('2026-10-19')).toBe(1); // Monday
    expect(weekday('2026-10-25')).toBe(7); // Sunday
    expect(mondayOf('2026-10-25')).toBe('2026-10-19');
    expect(mondayOf('2026-10-19')).toBe('2026-10-19');
  });

  it('writes short Chinese dates', () => {
    expect(shortDate('2026-10-21')).toBe('10/21 周三');
  });

  it('guards against non-finite and out-of-range offsets without throwing RangeError', () => {
    expect(addDays('2026-10-19', 1e15)).toBe('');
    expect(addDays('2026-10-19', -1e15)).toBe('');
    expect(addDays('2026-10-19', Number.NaN)).toBe('');
    expect(addDays('2026-10-19', Number.POSITIVE_INFINITY)).toBe('');
    expect(toISODate(new Date(Number.NaN))).toBe('');
  });

  it('matches UTC calendar arithmetic across leap years, century boundaries, and rollovers', () => {
    const DAY_MS = 24 * 60 * 60 * 1000;
    const baseMs = Date.UTC(2023, 0, 1);
    for (let i = 0; i < 1500; i += 7) {
      const iso = new Date(baseMs + i * DAY_MS).toISOString().slice(0, 10);
      const nextIso = new Date(baseMs + (i + 37) * DAY_MS).toISOString().slice(0, 10);
      expect(addDays(iso, 37)).toBe(nextIso);
      expect(daysBetween(iso, nextIso)).toBe(37);
      const utcDay = ((new Date(baseMs + i * DAY_MS).getUTCDay() + 6) % 7) + 1;
      expect(weekday(iso)).toBe(utcDay);
    }
    // Century non-leap (1900, 2100) vs 400-year leap (2000) and invalid day rollover (2026-02-30).
    expect(addDays('1900-02-28', 1)).toBe('1900-03-01');
    expect(addDays('2000-02-28', 1)).toBe('2000-02-29');
    expect(addDays('2000-02-29', 1)).toBe('2000-03-01');
    expect(addDays('2100-02-28', 1)).toBe('2100-03-01');
    expect(addDays('2026-02-30', 0)).toBe('2026-03-02');
    expect(daysBetween('1969-12-31', '1970-01-01')).toBe(1);
    expect(weekday('1969-12-31')).toBe(3); // Wednesday
  });
});
