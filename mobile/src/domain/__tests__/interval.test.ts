import { intervalFromMarks, sprintLimits } from '../interval';

describe('intervalFromMarks', () => {
  const limits = sprintLimits(10);

  it('times a valid interval', () => {
    const r = intervalFromMarks(0, 480, 240, limits);
    expect(r).toEqual({ ok: true, seconds: 2 });
  });

  it('rejects non-finite fps and frames', () => {
    expect(() => intervalFromMarks(0, 480, Number.NaN, limits)).toThrow();
    expect(() => intervalFromMarks(0, 480, Number.POSITIVE_INFINITY, limits)).toThrow();
    expect(() => intervalFromMarks(0, 480, 0, limits)).toThrow();
    expect(intervalFromMarks(Number.NaN, 480, 240, limits).ok).toBe(false);
    expect(intervalFromMarks(0, Number.NaN, 240, limits).ok).toBe(false);
    expect(intervalFromMarks(0, Number.POSITIVE_INFINITY, 240, limits).ok).toBe(false);
  });
});
