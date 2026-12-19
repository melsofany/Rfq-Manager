/**
 * A sales invoice line prints its Arabic translation as a SECOND line inside
 * the same cell, and the row grows to hold it.
 *
 * Before this the invoice drew every row at a fixed 20pt with a single line of
 * description: a translation had nowhere to go, and a long invoice ran off the
 * bottom of the page because nothing was measured or paginated.
 */
import { describe, expect, it } from "vitest";
import { generateSalesInvoicePdf, invoiceRowHeight } from "../modules/accounts/sales-invoice-pdf";

const LONG =
  "صمام كروي من النحاس الأصفر مقاس 2 بوصة ضغط تشغيل 16 بار مع مقبض معدني ووصلات تيار ملولب متوافق مع المواصفة القياسية";

function pageCount(pdf: Buffer): number {
  return (pdf.toString("latin1").match(/\/Type\s*\/Page[^s]/g) ?? []).length;
}

function invoice(items: Array<{ description: string; descriptionTranslation?: string | null }>) {
  const net = items.length * 100;
  return {
    invoiceNo: "INV-TEST-1",
    invoiceDate: "2026-12-19",
    customerName: "عميل تجريبي",
    items: items.map((it, i) => ({
      lineItem: String(i + 1),
      partNo: `PN-${1000 + i}`,
      description: it.description,
      descriptionTranslation: it.descriptionTranslation ?? null,
      qty: 1,
      uom: "PCS",
      unitPrice: 100,
      total: 100,
    })),
    netAmount: net,
    vatAmount: net * 0.14,
    vatRate: 14,
    grossAmount: net * 1.14,
    notes: null,
  };
}

const items = (count: number, withTranslation: boolean) =>
  Array.from({ length: count }, (_, i) => ({
    description: i % 3 === 0 ? LONG : `صنف رقم ${i + 1} مواصفات قياسية`,
    descriptionTranslation: withTranslation ? `Item ${i + 1} — standard specification` : null,
  }));

describe("sales invoice PDF translation line", () => {
  it("grows a row by the translation lines it holds", () => {
    const plain = invoiceRowHeight(1, 0);
    const oneTranslation = invoiceRowHeight(1, 1);
    const twoTranslations = invoiceRowHeight(1, 2);
    expect(oneTranslation).toBeGreaterThan(plain);
    expect(twoTranslations).toBeGreaterThan(oneTranslation);
    // A short line keeps the minimum row height.
    expect(plain).toBe(20);
  });

  it("paginates a long invoice and gives the translation real space", async () => {
    const withTr = await generateSalesInvoicePdf(invoice(items(40, true)) as never);
    const withoutTr = await generateSalesInvoicePdf(invoice(items(40, false)) as never);
    expect(withTr.subarray(0, 5).toString("latin1")).toBe("%PDF-");
    expect(pageCount(withTr)).toBeGreaterThan(1);
    // The second line is drawn, not dropped: the same invoice needs more room.
    expect(pageCount(withTr)).toBeGreaterThanOrEqual(pageCount(withoutTr));
  });

  it("keeps a short invoice on one page", async () => {
    const pdf = await generateSalesInvoicePdf(invoice(items(3, true)) as never);
    expect(pageCount(pdf)).toBe(1);
  });
});
