/**
 * Egyptian phone numbers — one cleaner, one validator.
 *
 * Operators paste numbers out of WhatsApp and spreadsheets, so the value is
 * cleaned before it is judged: spaces, dashes, dots and parentheses are
 * formatting, not data. What survives cleaning must be an Egyptian number of a
 * real length — a mobile (010/011/012/015 plus 8 digits, or +20 and the same
 * digits without the leading 0) or a landline (area code plus subscriber, 8 or
 * 9 digits after the country code). Anything else is refused with a message
 * that names the defect, because «رقم غير صحيح» tells the operator nothing.
 *
 * Stored form is E.164 with the plus: +201012345678. Readers of the column (the
 * duplicate check, the WhatsApp sender) work off `phoneDigits`, so a row
 * written before this rule (stored as 010…) still matches.
 *
 * This is the portal's mirror of artifacts/api-server/src/shared/phone.ts: the
 * browser refuses the same numbers before the request is sent, so the operator
 * sees the message next to the field instead of after a round trip. Keep the
 * two files in step.
 */

const BIDI_MARKS = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
/** Spaces (incl. non-breaking/thin), dashes, dots and parentheses are formatting. */
const FORMATTING = /[\s\u00a0\u2007\u202f\-\u2010-\u2015\u2212.()]/g;

/** Mobile prefixes of the national significant number (after the leading 1). */
const MOBILE_SECOND_DIGITS = ["0", "1", "2", "5"];

export function cleanPhoneInput(raw: unknown): string {
  if (raw === null || raw === undefined) return "";
  return String(raw).replace(BIDI_MARKS, "").replace(FORMATTING, "").trim();
}

/** Digits only — what two spellings of the same number have in common. */
export function phoneDigits(raw: unknown): string {
  return cleanPhoneInput(raw).replace(/\D/g, "");
}

export type PhoneCheck = { ok: true; value: string } | { ok: false; error: string };
/**
 * Cleaned, and in E.164 when it is an Egyptian number — otherwise cleaned as
 * typed. For paths that must not refuse a row (a supplier applying from abroad,
 * a spreadsheet mirror, an import): they still never store the formatting.
 */
export function tidyPhone(raw: unknown): string | null {
  const check = validateEgyptianPhone(raw);
  const value = check.ok ? check.value : cleanPhoneInput(raw);
  return value || null;
}

/**
 * Validates an Egyptian phone number and returns it in E.164 (`+20…`).
 * An empty input is `ok` with an empty value: whether the field is required is
 * the caller's rule, not the number's.
 */
export function validateEgyptianPhone(raw: unknown, label = "رقم الهاتف"): PhoneCheck {
  const cleaned = cleanPhoneInput(raw);
  if (cleaned === "") return { ok: true, value: "" };

  if (!/^\+?\d+$/.test(cleaned)) {
    return {
      ok: false,
      error: `${label}: فيه حروف أو رموز مش مسموحة. المسافات والشرطات والنقط والأقواس بتتشال تلقائي — اكتب الأرقام بس.`,
    };
  }

  let digits = cleaned.replace(/^\+/, "");
  if (digits.startsWith("00")) digits = digits.slice(2);
  const national = digits.startsWith("20") ? digits.slice(2) : digits.replace(/^0/, "");

  if (national.startsWith("1")) {
    if (!MOBILE_SECOND_DIGITS.includes(national.slice(1, 2))) {
      return {
        ok: false,
        error: `${label}: بادئة الموبايل غلط. أرقام الموبايل في مصر تبدأ بـ 010 أو 011 أو 012 أو 015.`,
      };
    }
    if (national.length !== 10) {
      return {
        ok: false,
        error: `${label}: رقم الموبايل المصري 11 رقم (زي 01012345678)، أو 10 أرقام بعد +20. اللي دخلته فيه ${national.length} رقم بعد كود الدولة.`,
      };
    }
    return { ok: true, value: `+20${national}` };
  }

  if (national.length < 8 || national.length > 9) {
    return {
      ok: false,
      error: `${label}: طول الرقم غلط. أرقام الأرضي في مصر 8 أو 9 أرقام بعد كود الدولة (زي 0223456789)، والموبايل يبدأ بـ 010/011/012/015.`,
    };
  }
  return { ok: true, value: `+20${national}` };
}
