import { arrayMax, arrayMaxBy, arrayMin, arrayMinBy } from '../array';

describe('arrayMin / arrayMax', () => {
  it('matches Math.min and Math.max semantics for empty, normal and NaN inputs', () => {
    expect(arrayMin([])).toBe(Infinity);
    expect(arrayMax([])).toBe(-Infinity);
    expect(arrayMin([3, -2, 7, 1])).toBe(-2);
    expect(arrayMax([3, -2, 7, 1])).toBe(7);
    expect(Number.isNaN(arrayMin([1, Number.NaN, 2]))).toBe(true);
    expect(Number.isNaN(arrayMax([1, Number.NaN, 2]))).toBe(true);
    expect(arrayMinBy([{ v: 5 }, { v: 2 }], (x) => x.v)).toBe(2);
    expect(arrayMaxBy([{ v: 5 }, { v: 2 }], (x) => x.v)).toBe(5);
  });

  it('handles 200,000 elements without call stack overflow', () => {
    const big = new Float64Array(200_000);
    for (let i = 0; i < big.length; i++) big[i] = i - 100_000;
    expect(arrayMin(big)).toBe(-100_000);
    expect(arrayMax(big)).toBe(99_999);
  });
});
