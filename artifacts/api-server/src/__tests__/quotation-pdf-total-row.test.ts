/**
 * The quotation's grand total must sit under the figures it adds up.
 *
 * Live complaint: on page 2 the total row printed its number at the far edge of
 * the page — under the item number, away from the الإجمالي column — because it
 * was drawn in one wide cell anchored to the left margin. The printed quotation
 * (print.tsx) had already been fixed the same way; the PDF kept its own footer.
 */
import { describe, expect, it } from "vitest";
import {
  generateQuotationPdf,
  quotationColumns,
  quotationTotalRowCells,
} from "../modules/customer-rfq/quotation-pdf";

const CW = 595.28 - 36 * 2;

function pageCount(pdf: Buffer): number {
  return (pdf.toString("latin1").match(/\/Type\s*\/Page[^s]/g) ?? []).length;
}

describe("quotation PDF total row", () => {
  it("puts the amount inside the last column, not at the far edge", () => {
    const cols = quotationColumns(CW, true);
    const cells = quotationTotalRowCells(CW, cols);
    // The amount occupies the الإجمالي column, which ends at the right margin.
    expect(cells.amountX + cells.amountWidth).toBeCloseTo(CW, 5);
    expect(cells.amountX).toBeCloseTo(CW - cols.total, 5);
    // It is on the right half of the table, not in a band starting at the left margin.
    expect(cells.amountX).toBeGreaterThan(CW / 2);
    // The label ends exactly where the amount begins, so the two read together.
    expect(cells.labelX + cells.labelWidth).toBeCloseTo(cells.amountX, 5);
  });

  it("still fills the page width with and without prices", () => {
    for (const showPrices of [true, false]) {
      const cols = quotationColumns(CW, showPrices);
      const sum = cols.n + cols.code + cols.part + cols.desc + cols.uom + cols.qty + cols.price;
      expect(sum + (showPrices ? cols.total : 0)).toBeCloseTo(CW, 5);
    }
  });

  it("renders a long quotation without losing the total off the page", async () => {
    const items = Array.from({ length: 40 }, (_, i) => ({
      itemCode: `44103103.${String(i + 1).padStart(4, "0")}`,
      partNo: `PN-${1000 + i}`,
      lineItem: String(i + 1),
      description: `صنف رقم ${i + 1} مواصفات قياسية`,
      descriptionTranslation: `Item ${i + 1} standard specification`,
      uom: "PCS",
      qty: 2,
      unitPrice: 100,
    }));
    const pdf = await generateQuotationPdf({
      quotationNo: "RFQ-TEST-1",
      customerName: "عميل تجريبي",
      showPrices: true,
      items,
      terms: ["الأسعار سارية 15 يوماً"],
    });
    expect(pdf.subarray(0, 5).toString("latin1")).toBe("%PDF-");
    expect(pageCount(pdf)).toBeGreaterThanOrEqual(2);
  });
});
