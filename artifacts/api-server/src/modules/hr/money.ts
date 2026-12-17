/**
 * Money precision — أرقام بمنزلتين عشريتين.
 *
 * A "two-decimal" check cannot be written as `Math.round(n * 100) === n * 100`.
 * Binary floating point has no exact representation for most two-decimal values,
 * so `n * 100` lands a hair off the integer: 1234567.89 * 100 is
 * 123456788.99999999, and 0.07 * 100 is 7.000000000000001. The equality is then
 * false and a perfectly valid amount is rejected with «لازم يكون بمنزلتين
 * عشريتين كحد أقصى» — a message that describes the opposite of what happened.
 * Roughly one in nine two-decimal values failed that test, salaries above a
 * million almost always.
 *
 * Comparing against a tolerance in piasters is what the rule actually means.
 */

/** Smallest difference, in piasters, that still counts as a third decimal. */
const CENT_TOLERANCE = 1e-6;

/** True when `n` is a finite number of whole piasters (at most two decimals). */
export function hasAtMostTwoDecimals(n: number): boolean {
  if (!Number.isFinite(n)) return false;
  const cents = n * 100;
  return Math.abs(cents - Math.round(cents)) < CENT_TOLERANCE;
}

/** Same rule for half-day steps (bonus / deduction days): at most one decimal, in halves. */
export function isHalfDayStep(n: number): boolean {
  if (!Number.isFinite(n)) return false;
  const halves = n * 2;
  return Math.abs(halves - Math.round(halves)) < CENT_TOLERANCE;
}
