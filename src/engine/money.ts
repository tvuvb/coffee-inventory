/** Integer-only math. No floating point for quantities or currency. */

export const MICRO = 1_000_000;

export function assertSafeInt(n: number, label = "value"): number {
  if (!Number.isSafeInteger(n)) throw new RangeError(`${label} must be a safe integer, got ${n}`);
  return n;
}

/** round(a * b / c) using BigInt, half away from zero. Result must fit a safe integer. */
export function mulDivRound(a: number, b: number, c: number): number {
  assertSafeInt(a, "a");
  assertSafeInt(b, "b");
  assertSafeInt(c, "c");
  if (c === 0) throw new RangeError("division by zero");
  let num = BigInt(a) * BigInt(b);
  let den = BigInt(c);
  if (den < BigInt(0)) {
    num = -num;
    den = -den;
  }
  const neg = num < BigInt(0);
  const absNum = neg ? -num : num;
  const q = absNum / den;
  const r = absNum % den;
  const rounded = r * BigInt(2) >= den ? q + BigInt(1) : q;
  const out = Number(neg ? -rounded : rounded);
  return assertSafeInt(out, "result");
}

/** Cost in cents of `qtyMicro` micro-units at `costCents` per `costPerMicroUnits`. */
export function costCentsOf(qtyMicro: number, costCents: number, costPerMicroUnits: number): number {
  return mulDivRound(qtyMicro, costCents, costPerMicroUnits);
}

/** Whole units (e.g. grams) to micro-units. Integers only. */
export function toMicro(units: number): number {
  return assertSafeInt(assertSafeInt(units, "units") * MICRO, "micro");
}
