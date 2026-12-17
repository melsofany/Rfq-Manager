import { describe, it, expect } from "vitest";
import { hasAtMostTwoDecimals, isHalfDayStep } from "../modules/hr/money";
import { parseMoney, parseDays } from "../modules/hr/discipline-logic";
import { isValidSalary } from "../modules/hr/onboarding-logic";
import { validateSetting } from "../modules/hr/settings-logic";

/**
 * A two-decimal check written as `Math.round(n * 100) === n * 100` is false for
 * about one in nine valid two-decimal values, because `n * 100` is not exactly
 * an integer in binary floating point (1234567.89 * 100 = 123456788.99999999).
 * Every one of those amounts used to be refused with "at most two decimals".
 */
describe("two-decimal amounts that binary floating point gets wrong", () => {
  const valid = [0.07, 0.29, 2.01, 2.03, 11.15, 1234567.89, 9999999.99];
  const invalid = [1.234, 0.001, 12.3456, -1.235];

  it("accepts whole-piaster amounts", () => {
    for (const v of valid) expect(hasAtMostTwoDecimals(v), String(v)).toBe(true);
  });

  it("still rejects a third decimal", () => {
    for (const v of invalid) expect(hasAtMostTwoDecimals(v), String(v)).toBe(false);
  });

  it("parseMoney accepts a seven-figure salary with piasters", () => {
    expect(parseMoney(1234567.89)).toBe(1234567.89);
    expect(parseMoney("1234567.89")).toBe(1234567.89);
    expect(parseMoney(0.07)).toBe(0.07);
  });

  it("parseMoney still refuses a third decimal, a negative and a non-number", () => {
    expect(parseMoney(1.234)).toBeNull();
    expect(parseMoney(-5)).toBeNull();
    expect(parseMoney("abc")).toBeNull();
  });

  it("isValidSalary accepts piasters at hire", () => {
    expect(isValidSalary(1234567.89)).toBe(true);
    expect(isValidSalary(0.07)).toBe(true);
    expect(isValidSalary(1.234)).toBe(false);
  });

  it("validateSetting accepts an insurance rate and a cap that carry piasters", () => {
    const rate = validateSetting("social_insurance", {
      employeeRatePct: 11.15,
      employerRatePct: 18.75,
      capAmount: 12345.67,
    });
    expect("value" in rate).toBe(true);

    const tax = validateSetting("income_tax", {
      brackets: [
        { upTo: 30000.07, ratePct: 0 },
        { upTo: null, ratePct: 22.5 },
      ],
    });
    expect("value" in tax).toBe(true);
  });

  it("validateSetting still refuses a third decimal", () => {
    const bad = validateSetting("social_insurance", {
      employeeRatePct: 11.155,
      employerRatePct: 18,
      capAmount: null,
    });
    expect("error" in bad).toBe(true);
  });
});

describe("half-day steps", () => {
  it("accepts halves and rejects quarters", () => {
    expect(isHalfDayStep(0.5)).toBe(true);
    expect(isHalfDayStep(30.5)).toBe(true);
    expect(isHalfDayStep(1.25)).toBe(false);
  });

  it("parseDays is unchanged for the documented range", () => {
    expect(parseDays(0.5)).toBe(0.5);
    expect(parseDays(31)).toBe(31);
    expect(parseDays(1.25)).toBeUndefined();
    expect(parseDays(0)).toBeUndefined();
  });
});
