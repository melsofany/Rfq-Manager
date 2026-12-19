/**
 * WhatsApp / SMS phone normalisation, shared by every send path.
 *
 * Suppliers often store more than one number in the phone field, separated by
 * `/`, `,`, `;`, `|`, or the word «أو»/«or». Live (RFQ CRQ-2026-000256) the whole
 * string `201147498505/201006110550` was handed to the WhatsApp API, which
 * rejected it with code 131009 on every template attempt. One normaliser, used
 * everywhere, makes that impossible to reintroduce on one path and not another.
 */

const INVISIBLE_MARKS = /[⁦⁧⁨⁩‎‏‪‫‬‭‮]/g;

/** Split a raw phone field into its candidate numbers, in the order written. */
export function splitPhoneCandidates(raw: string | null | undefined): string[] {
  if (!raw) return [];
  return raw
    .replace(INVISIBLE_MARKS, "")
    .split(/[\/,;|]|\s+or\s+|\s+أو\s+/i)
    .map((part) => part.trim())
    .filter(Boolean);
}

/** Normalise ONE number to digits in international form (Egypt: 20…). */
export function normalizeSinglePhone(raw: string): string {
  let cleaned = raw
    .replace(INVISIBLE_MARKS, "")
    .replace(/[\s\-()\.]/g, "")
    .replace(/\+/g, "");
  if (cleaned.startsWith("00")) cleaned = cleaned.slice(2);
  if (cleaned.length === 11 && cleaned.startsWith("0")) cleaned = "2" + cleaned;
  if (cleaned.length === 10 && cleaned.startsWith("1")) cleaned = "20" + cleaned;
  return cleaned;
}

/** A number WhatsApp can address: digits only, E.164-sized. */
export function isSendablePhone(normalized: string): boolean {
  return /^\d{10,15}$/.test(normalized);
}

export interface SendablePhone {
  /** The number to send to, or null when no candidate is sendable. */
  phone: string | null;
  /** Other numbers present in the field that were NOT used. */
  ignored: string[];
}

/**
 * Pick the number to send to from a raw phone field.
 *
 * The first sendable candidate wins (suppliers list their primary line first).
 * The rest are reported so the caller can log them — a silent drop would hide a
 * second contact the operator may need.
 */
export function pickSendablePhone(raw: string | null | undefined): SendablePhone {
  const normalized = splitPhoneCandidates(raw).map(normalizeSinglePhone);
  const phone = normalized.find(isSendablePhone) ?? null;
  const ignored = normalized.filter((n) => n !== phone);
  return { phone, ignored };
}

// ─── What a form accepts: Egyptian numbers ─────────────────────────────────
//
// The Add Supplier / Add Customer forms take an Egyptian number. Operators
// paste it out of WhatsApp and spreadsheets, so the value is cleaned before it
// is judged: spaces, dashes, dots and parentheses are formatting, not data.
// What survives cleaning must be an Egyptian number of a real length — a mobile
// (010/011/012/015 plus 8 digits, or +20 and the same digits without the leading
// 0) or a landline (area code plus subscriber, 8 or 9 digits after the country
// code). Anything else is refused with a message that names the defect, because
// «رقم غير صحيح» tells the operator nothing.
//
// Stored form is E.164 with the plus: +201012345678. Readers of the column (the
// duplicate check, the WhatsApp senders above) work off `phoneDigits`, so a row
// written before this rule (stored as 010…) still matches.
//
// The portal carries a mirror of this section (artifacts/rfq-portal/src/lib/phone.ts)
// so the browser refuses the same numbers before the request is sent. Keep the
// two in step.

/** Spaces (incl. non-breaking/thin), dashes, dots and parentheses are formatting. */
const FORMATTING = /[\s\u00a0\u2007\u202f\-\u2010-\u2015\u2212.()]/g;

/** Mobile prefixes of the national significant number (after the leading 1). */
const MOBILE_SECOND_DIGITS = ["0", "1", "2", "5"];

export function cleanPhoneInput(raw: unknown): string {
  if (raw === null || raw === undefined) return "";
  return String(raw).replace(INVISIBLE_MARKS, "").replace(FORMATTING, "").trim();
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
