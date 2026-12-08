/**
 * Allocation-free loop helpers for variable-length numeric arrays.
 * Avoids `Math.min(...arr)` / `Math.max(...arr)` call-stack overflow on long 240 fps frame arrays.
 */

/** Minimum of `xs`, matching `Math.min(...xs)` (`Infinity` when empty, `NaN` if any element is `NaN`). */
export function arrayMin(xs: ArrayLike<number>): number {
  let m = Infinity;
  for (let i = 0; i < xs.length; i++) {
    const v = xs[i];
    if (Number.isNaN(v)) return NaN;
    if (v < m) m = v;
  }
  return m;
}

/** Maximum of `xs`, matching `Math.max(...xs)` (`-Infinity` when empty, `NaN` if any element is `NaN`). */
export function arrayMax(xs: ArrayLike<number>): number {
  let m = -Infinity;
  for (let i = 0; i < xs.length; i++) {
    const v = xs[i];
    if (Number.isNaN(v)) return NaN;
    if (v > m) m = v;
  }
  return m;
}

/** Minimum of `fn(x)` over `xs`, without allocating an intermediate array. */
export function arrayMinBy<T>(xs: ArrayLike<T>, fn: (item: T, index: number) => number): number {
  let m = Infinity;
  for (let i = 0; i < xs.length; i++) {
    const v = fn(xs[i], i);
    if (Number.isNaN(v)) return NaN;
    if (v < m) m = v;
  }
  return m;
}

/** Maximum of `fn(x)` over `xs`, without allocating an intermediate array. */
export function arrayMaxBy<T>(xs: ArrayLike<T>, fn: (item: T, index: number) => number): number {
  let m = -Infinity;
  for (let i = 0; i < xs.length; i++) {
    const v = fn(xs[i], i);
    if (Number.isNaN(v)) return NaN;
    if (v > m) m = v;
  }
  return m;
}
