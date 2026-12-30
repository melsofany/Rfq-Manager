import { describe, it, expect } from "vitest";
import { rtl } from "../modules/rfq/rfq-pdf";

/**
 * PDFKit draws strictly left-to-right, so every line is reordered before it is
 * drawn. The failure this guards: a supplier name that mixes Arabic with Latin
 * — the normal shape here, «TEST — Cortoba (تجريبي)» — used to be reversed as
 * one block, which printed "Test Cortoba — (تجريبي)Cortoba — TEST".
 *
 * Note on the brackets: rtl() swaps them for a line that contains Arabic,
 * because the shaper draws a bracket next to Arabic mirrored. The drawn PDF
 * therefore reads «(تجريبي)» while the string handed to PDFKit is «)تجريبي(».
 */
describe("rtl() — mixed Arabic/Latin lines", () => {
  it("keeps a Latin-first mixed name in its written order", () => {
    expect(rtl("TEST — Cortoba (تجريبي)")).toBe("TEST — Cortoba )تجريبي(");
  });

  it("keeps the Latin runs whole when a mixed name is joined to a contact", () => {
    expect(rtl("TEST — Cortoba (تجريبي) — Cortoba Test")).toBe(
      "TEST — Cortoba )تجريبي( — Cortoba Test",
    );
  });

  it("still reverses a pure Arabic line word by word", () => {
    expect(rtl("شركة النور للتوريدات")).toBe("للتوريدات النور شركة");
  });

  it("puts the Latin part of an Arabic-first name to the left, undivided", () => {
    const out = rtl("شركة النور — Al-Noor Co.");
    expect(out).toContain("Al-Noor Co.");
    expect(out.indexOf("Al-Noor")).toBeLessThan(out.indexOf("شركة"));
  });

  it("leaves a Latin-only line untouched", () => {
    expect(rtl("Al-Noor Electric Co. (Egypt)")).toBe("Al-Noor Electric Co. (Egypt)");
  });

  it("keeps an Arabic sentence reversing as before", () => {
    expect(rtl("إلى المورّد:")).toBe("المورّد: إلى");
    expect(rtl("أسعار الأصناف التالية")).toBe("التالية الأصناف أسعار");
  });
});
