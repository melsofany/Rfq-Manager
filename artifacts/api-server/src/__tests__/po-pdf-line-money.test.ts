/**
 * The purchase order document prints every line WITHOUT VAT and adds VAT back
 * only on the lines whose stored price carries it. Ahmed (23 Dec 2026) sent a
 * photo of PO-2026-000127 whose «الإجمالي» column was empty, so nothing on the
 * page reconciled with the totals block: 33,113.16 + 4,236.84 = 37,350.00 was
 * the sum of the GROSS line values, and a reader had no way to see which line
 * the VAT came from.
 *
 * These numbers are the ones that PO prints, so a regression that starts taxing
 * every line, or that stops netting the price column, fails here.
 */
import { describe, expect, it } from "vitest";
import { poLineMoney, poTotals } from "../modules/po/po-pdf";

const taxLine = { qty: "1", unitPrice: 34500, taxIncluded: true };
const plainLine = { qty: "5", unitPrice: 570, taxIncluded: false };

describe("PO document line money", () => {
  it("prints a VAT-inclusive line net, and carries qty × net in the total", () => {
    const m = poLineMoney(taxLine);
    expect(m.netUnitPrice).toBe(30263.16); // 34500 ÷ 1.14
    expect(m.net).toBe(30263.16);
    expect(m.vat).toBe(4236.84); // 34500 − 30263.16
  });

  it("leaves a line without VAT untouched", () => {
    const m = poLineMoney(plainLine);
    expect(m.netUnitPrice).toBe(570);
    expect(m.net).toBe(2850); // 5 × 570 — the value the total column must show
    expect(m.vat).toBe(0);
  });

  it("adds VAT only to the lines that carry it", () => {
    const totals = poTotals([taxLine, plainLine] as never);
    expect(totals.subtotal).toBe(33113.16); // 30263.16 + 2850
    expect(totals.vat).toBe(4236.84); // from the tax-carrying line alone
    expect(totals.total).toBe(37350); // subtotal + VAT
  });

  it("adds no VAT at all when no line carries it", () => {
    const totals = poTotals([plainLine, { qty: 2, unitPrice: 100 }] as never);
    expect(totals.vat).toBe(0);
    expect(totals.subtotal).toBe(3050);
    expect(totals.total).toBe(3050);
  });

  it("follows the rate it is given instead of assuming 14%", () => {
    const m = poLineMoney({ qty: 1, unitPrice: 105, taxIncluded: true }, 5);
    expect(m.netUnitPrice).toBe(100);
    expect(m.vat).toBe(5);
  });

  it("keeps a missing quantity or price at zero instead of NaN", () => {
    const m = poLineMoney({ qty: null, unitPrice: null, taxIncluded: true });
    expect(m.net).toBe(0);
    expect(m.vat).toBe(0);
  });
});
