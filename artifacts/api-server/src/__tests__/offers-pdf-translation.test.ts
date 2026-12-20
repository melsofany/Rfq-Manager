/**
 * The offer-comparison PDF prints each item's Arabic translation as a SECOND
 * line under the description, and the row grows to hold it.
 *
 * Before this the comparison grid drew every row at a fixed 22pt with the
 * description on one clipped line, so a translation had nowhere to go: the
 * document was the one surface left without the second line. These guards fail
 * if the row height stops being measured from the text it prints.
 */
import { describe, expect, it } from "vitest";
import { generateOffersPdf, offersRowHeight, OFFERS_ROW_MIN_H } from "../modules/rfq/offers-pdf";

function pageCount(pdf: Buffer): number {
  return (pdf.toString("latin1").match(/\/Type\s*\/Page[^s]/g) ?? []).length;
}

const LONG = "CIRCUIT BREAKER COMPACT NSX100F - TMD - 100 A - 4 POLES 3D (SCHNEIDER CAT.)";
const LONG_AR = "قاطع كهربائي مدمج ثلاثي الأطوار بتيار مئة أمبير لأربعة أقطاب مع ملحقات التركيب";

function options(count: number, withTranslation: boolean) {
  return {
    rfqNo: "RFQ-TEST-900",
    customerRfqNo: "26R016030",
    exportDate: "2026-12-20",
    employeeName: "موظف",
    closeDate: "2026-12-24",
    itemAnalysis: Array.from({ length: count }, (_, i) => ({
      rfqItemId: i + 1,
      description: i % 3 === 0 ? LONG : `Item ${i + 1} standard specification`,
      descriptionTranslation: withTranslation
        ? i % 3 === 0
          ? LONG_AR
          : `بند رقم ${i + 1} بمواصفات قياسية`
        : null,
      partNo: `PN-${1000 + i}`,
      qty: 2,
      uom: "PCS",
      referencePrice: 100,
      minPrice: 90,
      maxPrice: 130,
      avgPrice: 110,
      offers: [
        {
          supplierName: "Supplier A",
          price: 90,
          priceWithVat: 102.6,
          taxIncluded: false,
          deliveryDays: 5,
          notes: null,
          deviation: -9,
          isLowest: true,
          isAnomaly: false,
        },
      ],
    })),
    supplierSummaries: [],
  };
}

describe("offer comparison PDF translation line", () => {
  it("grows a row by the translation line it holds", () => {
    // A short description on one line keeps the old fixed height.
    expect(offersRowHeight(9, 0)).toBe(OFFERS_ROW_MIN_H);
    // The second line adds its own height...
    expect(offersRowHeight(9, 8)).toBeGreaterThan(offersRowHeight(9, 0));
    // ...and a long description grows the row as well.
    expect(offersRowHeight(30, 8)).toBeGreaterThan(offersRowHeight(9, 8));
  });

  it("prints a valid comparison", async () => {
    const pdf = await generateOffersPdf(options(3, true) as never);
    expect(pdf.subarray(0, 5).toString("latin1")).toBe("%PDF-");
    expect(pageCount(pdf)).toBeLessThanOrEqual(2);
  });

  it("gives the second line real space on a full comparison", async () => {
    const withTr = await generateOffersPdf(options(20, true) as never);
    const withoutTr = await generateOffersPdf(options(20, false) as never);
    // The translated rows are taller, so the same comparison needs more room.
    // Before this change the translation was never drawn and both counts matched.
    expect(pageCount(withTr)).toBeGreaterThan(pageCount(withoutTr));
  });
});
