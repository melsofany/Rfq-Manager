import { describe, it, expect } from "vitest";
import { cleanPhoneInput, phoneDigits, validateEgyptianPhone } from "../shared/phone";

// The Add Supplier form stores a WhatsApp number. Operators paste it out of
// WhatsApp and Excel, so the cleaner removes formatting and the validator
// refuses only what is not an Egyptian number of a real length — and says
// which part is wrong instead of «رقم غير صحيح».
describe("cleanPhoneInput", () => {
  it("strips spaces, dashes, dots and parentheses", () => {
    expect(cleanPhoneInput(" +20 (10) 1234-56.78 ")).toBe("+201012345678");
  });

  it("strips non-breaking spaces and bidi marks pasted from WhatsApp", () => {
    expect(cleanPhoneInput("\u200f010\u00a01234\u200e5678")).toBe("01012345678");
  });
});

describe("validateEgyptianPhone", () => {
  it("accepts a local mobile with spaces and stores it in E.164", () => {
    expect(validateEgyptianPhone("010 1234 5678")).toEqual({
      ok: true,
      value: "+201012345678",
    });
  });

  it("accepts +20, 0020 and a bare national number as the same number", () => {
    for (const input of ["+20 101 234 5678", "00201012345678", "1012345678", "01012345678"]) {
      expect(validateEgyptianPhone(input)).toEqual({ ok: true, value: "+201012345678" });
    }
  });

  it("accepts the 011, 012 and 015 mobile prefixes", () => {
    for (const prefix of ["011", "012", "015"]) {
      expect(validateEgyptianPhone(`${prefix}12345678`)).toEqual({
        ok: true,
        value: `+20${prefix.slice(1)}12345678`,
      });
    }
  });

  it("accepts a Cairo landline", () => {
    expect(validateEgyptianPhone("0223456789")).toEqual({ ok: true, value: "+20223456789" });
  });

  it("treats an empty value as absent, not invalid", () => {
    expect(validateEgyptianPhone("")).toEqual({ ok: true, value: "" });
    expect(validateEgyptianPhone(null)).toEqual({ ok: true, value: "" });
    expect(validateEgyptianPhone("  ( ) ")).toEqual({ ok: true, value: "" });
  });

  it("rejects a number that is too short and names the length it got", () => {
    const result = validateEgyptianPhone("0101234");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("رقم الموبايل المصري 11 رقم");
      expect(result.error).toContain("7");
    }
  });

  it("rejects a mobile with a prefix Egypt does not issue", () => {
    const result = validateEgyptianPhone("01312345678");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("010 أو 011 أو 012 أو 015");
  });

  it("rejects letters and symbols that cleaning does not remove", () => {
    const result = validateEgyptianPhone("01012abc678");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("حروف أو رموز");
  });

  it("rejects a landline that is neither 8 nor 9 digits", () => {
    const result = validateEgyptianPhone("02234567");
    expect(result.ok).toBe(false);
  });

  it("names the field in the message", () => {
    const result = validateEgyptianPhone("0101234", "رقم واتساب");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.startsWith("رقم واتساب:")).toBe(true);
  });
});

describe("phoneDigits", () => {
  it("makes two spellings of one number comparable", () => {
    expect(phoneDigits("01012345678")).toBe("01012345678");
    expect(phoneDigits("+20 101 234 5678")).toBe("201012345678");
  });
});
