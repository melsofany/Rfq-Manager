import PDFDocument from "pdfkit";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";
import { existsSync, readFileSync } from "fs";

const VAT_RATE = 0.14;

export interface OffersPdfOptions {
  rfqNo: string;
  customerRfqNo: string;
  exportDate: string;
  employeeName?: string | null;
  closeDate?: string | null;
  itemAnalysis: Array<{
    rfqItemId: number;
    description: string;
    /**
     * The stored Arabic translation of the description, printed as a SECOND
     * line under the original in the same cell. The original is never changed.
     */
    descriptionTranslation?: string | null;
    partNo?: string | null;
    qty?: number | null;
    uom?: string | null;
    referencePrice?: number | null;
    minPrice?: number | null;
    maxPrice?: number | null;
    avgPrice?: number | null;
    offers: Array<{
      supplierName: string;
      price: number;
      priceWithVat: number;
      taxIncluded: boolean;
      deliveryDays?: number | null;
      notes?: string | null;
      deviation: number;
      isLowest: boolean;
      isAnomaly: boolean;
      notPriced?: boolean;
    }>;
  }>;
  supplierSummaries?: Array<{
    supplierName: string;
    generalNotes?: string | null;
    attachments?: Array<{ fileName: string; mimeType?: string; content?: string }>;
  }>;
}

// Bundle: dist/assets (copied by build.mjs). Source/tests: src/assets.
function assetPath(rel: string): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const bundled = resolve(here, rel);
  if (existsSync(bundled)) return bundled;
  return resolve(here, "../..", rel);
}

/**
 * The logo, read from the asset the other documents use.
 *
 * It used to be an inline base64 literal whose bytes no longer matched
 * `assets/logo.png`; PDFKit decodes a PNG asynchronously, so the bad image threw
 * outside the `try` around `doc.image()` and the export never produced a file.
 */
function getLogoBuffer(): Buffer | null {
  try {
    const logoPath = assetPath("assets/logo.png");
    if (existsSync(logoPath)) return readFileSync(logoPath);
  } catch {
    // no logo is better than no document
  }
  return null;
}

function getFontPath(): string | null {
  try {
    const fontPath = assetPath("assets/fonts/Amiri-Regular.ttf");
    if (existsSync(fontPath)) return fontPath;
  } catch {
    // ignore
  }
  return null;
}

// ─── RTL helper ─────────────────────────────────────────────────────────────
// fontkit shapes an Arabic word correctly but lays the string out left to
// right, so the WORD ORDER is reversed to make a line read right to left --
// the same rule po-pdf.ts, rfq-pdf.ts, quotation-pdf.ts and sales-invoice-pdf.ts
// use. Checked against a rendered quotation: with the reversal the line reads
// "قاطع كهربائي مدمج NSX100F ...", without it the same line prints backwards.
const ARABIC_RE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;

function rtl(text: string): string {
  if (!text) return text;
  const trimmed = text.trim();
  if (!ARABIC_RE.test(trimmed)) return trimmed;
  const words = trimmed.split(/\s+/);
  if (words.length <= 1) return trimmed;
  return words.reverse().join(" ");
}

/** The minimum height of one comparison row (it held a single line before). */
export const OFFERS_ROW_MIN_H = 22;
const ROW_PAD_V = 5;
const DESC_FONT_SIZE = 7.5;
const TR_FONT_SIZE = 6.5;

/**
 * The height one comparison row needs for the text it will print.
 *
 * A row was a fixed 22pt with one clipped line of description, so a
 * translation had nowhere to go. The caller measures the original and the
 * translation with the exact options it draws them with and passes the heights
 * here; the row grows to hold both and never shrinks below its old height.
 */
export function offersRowHeight(descHeight: number, trHeight: number): number {
  return Math.max(
    OFFERS_ROW_MIN_H,
    ROW_PAD_V + descHeight + (trHeight > 0 ? trHeight + 2 : 0) + ROW_PAD_V,
  );
}

function fmt(n: number): string {
  return n.toLocaleString("en-EG", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function generateOffersPdf(opts: OffersPdfOptions): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const hardTimeout = setTimeout(() => {
      reject(new Error("PDF generation timed out"));
    }, 20_000);

    let settled = false;
    const settle = (fn: () => void) => {
      if (!settled) {
        settled = true;
        clearTimeout(hardTimeout);
        fn();
      }
    };

    try {
      const doc = new PDFDocument({
        size: "A4",
        layout: "landscape",
        margins: { top: 36, bottom: 36, left: 36, right: 36 },
        autoFirstPage: true,
        compress: true,
        bufferPages: false,
      });

      const chunks: Buffer[] = [];
      doc.on("data", (chunk: Buffer) => chunks.push(chunk));
      doc.on("end", () => settle(() => resolve(Buffer.concat(chunks))));
      doc.on("error", (err: Error) => settle(() => reject(err)));

      const fontPath = getFontPath();
      const FONT = fontPath ? "Amiri" : "Helvetica";
      const FONT_BOLD = fontPath ? "Amiri" : "Helvetica-Bold";
      if (fontPath) doc.registerFont("Amiri", fontPath);

      const PAGE_W = doc.page.width;
      const MARGIN = 36;
      const CONTENT_W = PAGE_W - MARGIN * 2;

      const BLUE = "#1a3a5c";
      const GOLD = "#c8a84b";
      const GREEN = "#166534";
      const AMBER = "#b45309";
      const GREY = "#f4f8fc";
      const BORDER = "#d0dbe8";

      // ── HEADER ────────────────────────────────────────────────────────────
      const HEADER_H = 72;
      doc.rect(MARGIN, MARGIN, CONTENT_W, HEADER_H).fill(BLUE);

      const logo = getLogoBuffer();
      if (logo) {
        try {
          doc.image(logo, MARGIN + CONTENT_W - 68, MARGIN + 6, { height: 58 });
        } catch {
          /* skip */
        }
      }

      doc
        .font(FONT)
        .fontSize(15)
        .fillColor(GOLD)
        .text(
          "\u0642\u0631\u0637\u0628\u0629 \u0644\u0644\u062a\u0648\u0631\u064a\u062f\u0627\u062a",
          MARGIN + 14,
          MARGIN + 8,
          { lineBreak: false },
        );
      doc
        .font(FONT)
        .fontSize(9)
        .fillColor("#aaccee")
        .text("Cortoba Supplies", MARGIN + 14, MARGIN + 30, { lineBreak: false });
      doc
        .font(FONT)
        .fontSize(11)
        .fillColor("#ffffff")
        .text("RFQ PRICE COMPARISON REPORT", MARGIN + 14, MARGIN + 48, { lineBreak: false });
      doc
        .font(FONT)
        .fontSize(8)
        .fillColor(GOLD)
        .text(
          "\u062a\u0642\u0631\u064a\u0631 \u0645\u0642\u0627\u0631\u0646\u0629 \u0639\u0631\u0648\u0636 \u0627\u0644\u0623\u0633\u0639\u0627\u0631",
          MARGIN + 14,
          MARGIN + 62,
          { lineBreak: false },
        );

      // ── INFO BAND ─────────────────────────────────────────────────────────
      const infoY = MARGIN + HEADER_H + 4;
      doc.rect(MARGIN, infoY, CONTENT_W, 42).fill(GREY);
      doc.rect(MARGIN, infoY + 40, CONTENT_W, 2).fill(GOLD);

      const infoCells: Array<{ label: string; labelAr: string; value: string }> = [
        {
          label: "Internal RFQ",
          labelAr:
            "\u0631\u0642\u0645 \u0627\u0644\u0637\u0644\u0628 \u0627\u0644\u062f\u0627\u062e\u0644\u064a",
          value: opts.rfqNo,
        },
        {
          label: "Customer RFQ",
          labelAr: "\u0631\u0642\u0645 \u0637\u0644\u0628 \u0627\u0644\u0639\u0645\u064a\u0644",
          value: opts.customerRfqNo,
        },
        {
          label: "Prepared By",
          labelAr: "\u0623\u0639\u062f\u0647",
          value: opts.employeeName || "—",
        },
        {
          label: "Close Date",
          labelAr: "\u062a\u0627\u0631\u064a\u062e \u0627\u0644\u0625\u063a\u0644\u0627\u0642",
          value: opts.closeDate || "—",
        },
        {
          label: "Export Date",
          labelAr: "\u062a\u0627\u0631\u064a\u062e \u0627\u0644\u062a\u0635\u062f\u064a\u0631",
          value: opts.exportDate,
        },
        {
          label: "Items",
          labelAr: "\u0639\u062f\u062f \u0627\u0644\u0628\u0646\u0648\u062f",
          value: String(opts.itemAnalysis.length),
        },
        {
          label: "VAT Rate",
          labelAr: "\u0646\u0633\u0628\u0629 \u0636 \u0642 \u0645",
          value: "14%",
        },
      ];

      const cellW = CONTENT_W / infoCells.length;
      infoCells.forEach((c, i) => {
        const cx = MARGIN + i * cellW;
        doc
          .font(FONT)
          .fontSize(6)
          .fillColor("#8899aa")
          .text(c.labelAr, cx + 2, infoY + 4, {
            width: cellW - 4,
            align: "center",
            lineBreak: false,
          });
        doc
          .font(FONT)
          .fontSize(5.5)
          .fillColor("#aaaaaa")
          .text(c.label, cx + 2, infoY + 14, {
            width: cellW - 4,
            align: "center",
            lineBreak: false,
          });
        doc
          .font(FONT_BOLD)
          .fontSize(9)
          .fillColor(BLUE)
          .text(c.value, cx + 2, infoY + 24, {
            width: cellW - 4,
            align: "center",
            lineBreak: false,
          });
      });

      // ── VAT NOTE ──────────────────────────────────────────────────────────
      const noteY = infoY + 48;
      doc
        .font(FONT)
        .fontSize(7)
        .fillColor("#555555")
        .text(
          '(*) \u0627\u0644\u0623\u0633\u0639\u0627\u0631 \u0641\u064a \u0639\u0645\u0648\u062f "\u0634\u0627\u0645\u0644\u0627\u064b \u0636.q.\u0645" \u062a\u0634\u0645\u0644 14% \u0625\u0630\u0627 \u0644\u0645 \u062a\u0643\u0646 \u0645\u062f\u0631\u062c\u0629 \u0623\u0635\u0644\u0627\u064b \u2014 Prices in "Incl. VAT" column = original \u00d7 1.14 when tax excluded, or as-is when included.',
          MARGIN,
          noteY,
          { width: CONTENT_W, lineBreak: false },
        );

      // ── TABLE ─────────────────────────────────────────────────────────────
      let y = noteY + 16;

      const allSuppliers = Array.from(
        new Set(opts.itemAnalysis.flatMap((ia) => ia.offers.map((o) => o.supplierName))),
      );

      const mainCols = [
        { label: "#", w: 26 },
        { label: "Description / \u0627\u0644\u0628\u064a\u0627\u0646", w: 160 },
        { label: "Part No", w: 82 },
        { label: "QTY / \u0627\u0644\u0643\u0645\u064a\u0629", w: 54 },
      ];
      const SUMMARY_W = 148;
      const mainW = mainCols.reduce((s, c) => s + c.w, 0);
      const remaining = CONTENT_W - mainW - SUMMARY_W;
      const supGroupW =
        allSuppliers.length > 0 ? Math.max(90, Math.floor(remaining / allSuppliers.length)) : 90;
      const supColW = Math.floor(supGroupW / 2);

      const totalTableW = mainW + supGroupW * allSuppliers.length + SUMMARY_W;
      const tableX = MARGIN + Math.max(0, (CONTENT_W - totalTableW) / 2);
      const ROW_H = OFFERS_ROW_MIN_H;
      const NOTES_ROW_H = 14;
      const PAGE_H = doc.page.height;

      const addContinuationPage = (): number => {
        doc.addPage({
          size: "A4",
          layout: "landscape",
          margins: { top: MARGIN, bottom: MARGIN, left: MARGIN, right: MARGIN },
        });
        doc.rect(MARGIN, MARGIN, CONTENT_W, 22).fill(BLUE);
        doc
          .font(FONT_BOLD)
          .fontSize(9)
          .fillColor(GOLD)
          .text(`\u062a\u0627\u0628\u0639 - ${opts.rfqNo}`, MARGIN + 8, MARGIN + 6, {
            lineBreak: false,
          });
        return MARGIN + 28;
      };

      const drawHeader = (hy: number): number => {
        doc.rect(tableX, hy, totalTableW, ROW_H).fill(BLUE);

        let cx = tableX;
        mainCols.forEach((col) => {
          doc
            .font(FONT_BOLD)
            .fontSize(7)
            .fillColor("#ffffff")
            .text(col.label, cx + 2, hy + 7, {
              width: col.w - 4,
              align: "center",
              lineBreak: false,
            });
          cx += col.w;
        });

        allSuppliers.forEach((s) => {
          doc
            .font(FONT_BOLD)
            .fontSize(7)
            .fillColor("#ffffff")
            .text(s, cx + 2, hy + 7, { width: supGroupW - 4, align: "center", lineBreak: false });
          cx += supGroupW;
        });

        doc
          .font(FONT_BOLD)
          .fontSize(7)
          .fillColor("#ffffff")
          .text("\u0645\u0644\u062e\u0635 / Summary (Incl. VAT)", cx + 2, hy + 7, {
            width: SUMMARY_W - 4,
            align: "center",
            lineBreak: false,
          });

        const subY = hy + ROW_H;
        doc.rect(tableX, subY, totalTableW, 16).fill("#2a4a6c");

        cx = tableX;
        mainCols.forEach((col) => {
          doc.rect(cx, subY, col.w, 16).stroke(BORDER);
          cx += col.w;
        });
        allSuppliers.forEach(() => {
          doc
            .font(FONT)
            .fontSize(6.5)
            .fillColor(GOLD)
            .text(
              "\u0627\u0644\u0633\u0639\u0631 \u0627\u0644\u0623\u0635\u0644\u064a",
              cx + 2,
              subY + 4,
              { width: supColW - 4, align: "center", lineBreak: false },
            );
          cx += supColW;
          doc
            .font(FONT)
            .fontSize(6.5)
            .fillColor(GOLD)
            .text("\u0634\u0627\u0645\u0644 \u0636.q.\u0645 *", cx + 2, subY + 4, {
              width: supColW - 4,
              align: "center",
              lineBreak: false,
            });
          cx += supColW;
        });
        doc.rect(cx, subY, SUMMARY_W, 16).stroke(BORDER);

        return subY + 16;
      };

      y = drawHeader(y);

      opts.itemAnalysis.forEach((item, idx) => {
        // The description cell carries the original and, under it, its Arabic
        // second line. Measure both with the options they are drawn with, so
        // the row height is the height that appears on the page.
        const descW = mainCols[1].w - 6;
        const descText = item.description ?? "";
        const trRaw = (item.descriptionTranslation ?? "").trim();
        // Arabic needs the Arabic font; without it the line is left out rather
        // than printed as unreadable boxes.
        const trText = fontPath && trRaw ? rtl(trRaw) : "";
        doc.font(FONT).fontSize(DESC_FONT_SIZE);
        const descH = doc.heightOfString(descText, { width: descW, lineBreak: true });
        const trH = trText
          ? doc
              .font(FONT)
              .fontSize(TR_FONT_SIZE)
              .heightOfString(trText, { width: descW, lineBreak: true })
          : 0;
        const rowH = offersRowHeight(descH, trH);

        // ── check space for item row + potential notes row ────────────────
        if (y + rowH > PAGE_H - MARGIN - 20) {
          y = addContinuationPage();
          y = drawHeader(y);
        }

        const rowBg = idx % 2 === 0 ? "#ffffff" : GREY;
        doc.rect(tableX, y, totalTableW, rowH).fill(rowBg);

        let cx = tableX;
        mainCols.forEach((col) => {
          doc.rect(cx, y, col.w, rowH).stroke(BORDER);
          cx += col.w;
        });
        allSuppliers.forEach(() => {
          doc.rect(cx, y, supGroupW, rowH).stroke(BORDER);
          cx += supGroupW;
        });
        doc.rect(cx, y, SUMMARY_W, rowH).stroke(BORDER);

        cx = tableX;
        const textY = y + 7;

        doc
          .font(FONT)
          .fontSize(7.5)
          .fillColor("#555")
          .text(String(idx + 1), cx + 2, textY, {
            width: mainCols[0].w - 4,
            align: "center",
            lineBreak: false,
          });
        cx += mainCols[0].w;

        doc
          .font(FONT)
          .fontSize(DESC_FONT_SIZE)
          .fillColor("#1a1a1a")
          .text(descText, cx + 3, y + ROW_PAD_V, { width: descW, lineBreak: true });
        // The translation is a second line in the same cell: the original above
        // is printed exactly as stored.
        if (trText) {
          doc
            .font(FONT)
            .fontSize(TR_FONT_SIZE)
            .fillColor("#5b6b7c")
            .text(trText, cx + 3, doc.y + 2, { width: descW, lineBreak: true });
        }
        cx += mainCols[1].w;

        doc
          .font(FONT)
          .fontSize(7)
          .fillColor("#555")
          .text(item.partNo ?? "—", cx + 2, textY, {
            width: mainCols[2].w - 4,
            align: "center",
            lineBreak: false,
          });
        cx += mainCols[2].w;

        doc
          .font(FONT)
          .fontSize(7.5)
          .fillColor("#333")
          .text(item.qty != null ? `${item.qty} ${item.uom ?? ""}`.trim() : "—", cx + 2, textY, {
            width: mainCols[3].w - 4,
            align: "center",
            lineBreak: false,
          });
        cx += mainCols[3].w;

        const bySupplier: Record<
          string,
          {
            price: number;
            priceWithVat: number;
            isLowest: boolean;
            isAnomaly: boolean;
            notes?: string | null;
            deliveryDays?: number | null;
          }
        > = {};
        for (const o of item.offers) {
          bySupplier[o.supplierName] = {
            price: o.price,
            priceWithVat: o.priceWithVat,
            isLowest: o.isLowest,
            isAnomaly: o.isAnomaly,
            notes: o.notes,
            deliveryDays: o.deliveryDays,
          };
        }

        allSuppliers.forEach((s) => {
          const p = bySupplier[s];
          if (!p) {
            doc
              .font(FONT)
              .fontSize(7.5)
              .fillColor("#aaa")
              .text("—", cx + 2, textY, { width: supColW - 4, align: "center", lineBreak: false });
            cx += supColW;
            doc
              .font(FONT)
              .fontSize(7.5)
              .fillColor("#aaa")
              .text("—", cx + 2, textY, { width: supColW - 4, align: "center", lineBreak: false });
            cx += supColW;
          } else {
            const priceColor = p.isLowest ? GREEN : p.isAnomaly ? AMBER : "#333";
            doc
              .font(FONT)
              .fontSize(7.5)
              .fillColor("#555")
              .text(fmt(p.price), cx + 2, textY, {
                width: supColW - 4,
                align: "right",
                lineBreak: false,
              });
            cx += supColW;
            doc
              .font(FONT_BOLD)
              .fontSize(7.5)
              .fillColor(priceColor)
              .text(fmt(p.priceWithVat) + (p.isLowest ? " \u2713" : ""), cx + 2, textY, {
                width: supColW - 4,
                align: "right",
                lineBreak: false,
              });
            cx += supColW;
          }
        });

        const summaryText =
          item.minPrice != null
            ? `\u0623\u0642\u0644: ${fmt(item.minPrice)}\n\u0645\u062a\u0648\u0633\u0637: ${fmt(item.avgPrice!)}\n\u0623\u0639\u0644\u0649: ${fmt(item.maxPrice!)}`
            : "\u0644\u0627 \u062a\u0648\u062c\u062f \u0639\u0631\u0648\u0636";
        doc
          .font(FONT)
          .fontSize(6.5)
          .fillColor("#444")
          .text(summaryText, cx + 2, y + 3, {
            width: SUMMARY_W - 6,
            align: "center",
            lineBreak: true,
          });

        y += rowH;

        // ── ITEM DETAILS ROW (delivery days + notes) ─────────────────────
        const DETAILS_ROW_H = 20;
        const itemHasDetails = allSuppliers.some(
          (s) => bySupplier[s]?.notes || bySupplier[s]?.deliveryDays != null,
        );
        if (itemHasDetails) {
          if (y + DETAILS_ROW_H > PAGE_H - MARGIN - 20) {
            y = addContinuationPage();
            y = drawHeader(y);
          }
          doc.rect(tableX, y, totalTableW, DETAILS_ROW_H).fill("#fef3c7");
          doc.rect(tableX, y, totalTableW, DETAILS_ROW_H).stroke("#fcd34d");

          // Label column
          doc
            .font(FONT_BOLD)
            .fontSize(7)
            .fillColor("#92400e")
            .text("مدة / ملاحظات", tableX + 2, y + 5, {
              width: mainW - 4,
              align: "center",
              lineBreak: false,
            });

          let nx = tableX + mainW;
          allSuppliers.forEach((s) => {
            const entry = bySupplier[s];
            const parts: string[] = [];
            if (entry?.deliveryDays != null) {
              parts.push("مدة: " + entry.deliveryDays + " يوم");
            }
            if (entry?.notes) {
              parts.push(entry.notes);
            }
            if (parts.length > 0) {
              doc
                .font(FONT)
                .fontSize(7.5)
                .fillColor("#78350f")
                .text(parts.join(" | "), nx + 3, y + 5, {
                  width: supGroupW - 6,
                  lineBreak: false,
                  ellipsis: true,
                });
            }
            nx += supGroupW;
          });

          y += DETAILS_ROW_H;
        }
      });
      // ── GENERAL NOTES & ATTACHMENTS SECTION ───────────────────────────────
      const hasGeneralNotes = opts.supplierSummaries?.some((s) => s.generalNotes);
      const hasAttachments = opts.supplierSummaries?.some((s) => s.attachments?.length);

      if (hasGeneralNotes || hasAttachments) {
        // Start a new page for notes/attachments
        doc.addPage({
          size: "A4",
          layout: "landscape",
          margins: { top: MARGIN, bottom: MARGIN, left: MARGIN, right: MARGIN },
        });
        let sy = MARGIN;

        // Section header bar
        doc.rect(MARGIN, sy, CONTENT_W, 28).fill(BLUE);
        doc
          .font(FONT_BOLD)
          .fontSize(12)
          .fillColor(GOLD)
          .text(
            "\u0645\u0644\u0627\u062d\u0638\u0627\u062a \u0648\u0645\u0631\u0641\u0642\u0627\u062a \u0627\u0644\u0645\u0648\u0631\u062f\u064a\u0646",
            MARGIN + 12,
            sy + 6,
            { lineBreak: false },
          );
        doc
          .font(FONT)
          .fontSize(8)
          .fillColor("#aaccee")
          .text("Supplier Notes & Attachments", MARGIN + 12, sy + 19, { lineBreak: false });
        // RFQ reference on right
        doc
          .font(FONT)
          .fontSize(8)
          .fillColor("#ffffff")
          .text(opts.rfqNo, MARGIN + CONTENT_W - 120, sy + 10, {
            width: 110,
            align: "right",
            lineBreak: false,
          });
        sy += 36;

        // ── General Notes ──────────────────────────────────────────────────
        if (hasGeneralNotes) {
          // Sub-header
          doc.rect(MARGIN, sy, CONTENT_W, 18).fill("#e8f0f8");
          doc.rect(MARGIN, sy, 4, 18).fill(BLUE);
          doc
            .font(FONT_BOLD)
            .fontSize(9)
            .fillColor(BLUE)
            .text(
              "\u0627\u0644\u0645\u0644\u0627\u062d\u0638\u0627\u062a \u0627\u0644\u0639\u0627\u0645\u0629 \u0644\u0643\u0644 \u0645\u0648\u0631\u062f  |  General Notes per Supplier",
              MARGIN + 10,
              sy + 4,
              { lineBreak: false },
            );
          sy += 22;

          for (const s of opts.supplierSummaries ?? []) {
            if (!s.generalNotes) continue;
            if (sy + 20 > PAGE_H - MARGIN - 10) {
              doc.addPage({
                size: "A4",
                layout: "landscape",
                margins: { top: MARGIN, bottom: MARGIN, left: MARGIN, right: MARGIN },
              });
              sy = MARGIN;
            }
            // Supplier name column
            doc.rect(MARGIN, sy, 160, 18).fill("#dce8f5");
            doc
              .font(FONT_BOLD)
              .fontSize(8)
              .fillColor(BLUE)
              .text(s.supplierName, MARGIN + 6, sy + 4, {
                width: 148,
                lineBreak: false,
                ellipsis: true,
              });
            // Notes column
            doc.rect(MARGIN + 160, sy, CONTENT_W - 160, 18).fill("#fafcff");
            doc.rect(MARGIN, sy, CONTENT_W, 18).stroke(BORDER);
            doc
              .font(FONT)
              .fontSize(8)
              .fillColor("#1a1a1a")
              .text(s.generalNotes, MARGIN + 168, sy + 4, {
                width: CONTENT_W - 176,
                lineBreak: false,
                ellipsis: true,
              });
            sy += 18;
          }
          sy += 12;
        }

        // ── Attachments — each attachment gets its own full page ──────────
        if (hasAttachments) {
          const IMAGE_MIMES = new Set([
            "image/png",
            "image/jpeg",
            "image/jpg",
            "image/gif",
            "image/webp",
            "image/bmp",
          ]);

          for (const s of opts.supplierSummaries ?? []) {
            if (!s.attachments?.length) continue;
            for (const att of s.attachments) {
              // Every attachment gets a dedicated landscape A4 page
              doc.addPage({
                size: "A4",
                layout: "landscape",
                margins: { top: MARGIN, bottom: MARGIN, left: MARGIN, right: MARGIN },
              });

              // ── Page header bar ──────────────────────────────────────
              doc.rect(MARGIN, MARGIN, CONTENT_W, 28).fill(BLUE);
              doc
                .font(FONT_BOLD)
                .fontSize(11)
                .fillColor(GOLD)
                .text(
                  "\u0645\u0631\u0641\u0642\u0627\u062a \u0627\u0644\u0645\u0648\u0631\u062f\u064a\u0646  |  Supplier Attachments",
                  MARGIN + 12,
                  MARGIN + 6,
                  { lineBreak: false },
                );
              doc
                .font(FONT)
                .fontSize(8)
                .fillColor("#ffffff")
                .text(opts.rfqNo, MARGIN + CONTENT_W - 120, MARGIN + 10, {
                  width: 110,
                  align: "right",
                  lineBreak: false,
                });

              // ── Supplier + filename info strip ───────────────────────
              const stripY = MARGIN + 34;
              doc.rect(MARGIN, stripY, CONTENT_W, 22).fill("#e8f0f8");
              doc.rect(MARGIN, stripY, 4, 22).fill(GOLD);

              doc
                .font(FONT_BOLD)
                .fontSize(8)
                .fillColor(BLUE)
                .text(s.supplierName, MARGIN + 10, stripY + 4, {
                  width: 200,
                  lineBreak: false,
                  ellipsis: true,
                });
              doc
                .font(FONT)
                .fontSize(7.5)
                .fillColor("#555")
                .text("\uD83D\uDCCE " + att.fileName, MARGIN + 220, stripY + 6, {
                  width: CONTENT_W - 224,
                  lineBreak: false,
                  ellipsis: true,
                });

              // ── Image area ──────────────────────────────────────────
              const imgAreaY = stripY + 28;
              const imgAreaH = doc.page.height - imgAreaY - MARGIN - 10;
              const imgAreaW = CONTENT_W;

              const isImage = IMAGE_MIMES.has((att.mimeType ?? "").toLowerCase());
              if (isImage && att.content) {
                try {
                  const imgBuf = Buffer.from(att.content, "base64");
                  // Fit the image inside the available area while keeping aspect ratio
                  doc.image(imgBuf, MARGIN, imgAreaY, {
                    width: imgAreaW,
                    height: imgAreaH,
                    fit: [imgAreaW, imgAreaH],
                    align: "center",
                    valign: "center",
                  });
                } catch {
                  // If the image can't be decoded, fall back to a text placeholder
                  doc
                    .font(FONT)
                    .fontSize(10)
                    .fillColor("#888")
                    .text(
                      "\u2022 \u062a\u0639\u0630\u0651\u0631 \u0639\u0631\u0636 \u0627\u0644\u0635\u0648\u0631\u0629 | Could not render image",
                      MARGIN,
                      imgAreaY + imgAreaH / 2,
                      { width: imgAreaW, align: "center", lineBreak: false },
                    );
                }
              } else {
                // Non-image file (PDF, Excel, Word…) — show descriptive placeholder
                doc.rect(MARGIN, imgAreaY, imgAreaW, imgAreaH).fill("#f9fafb").stroke(BORDER);
                doc
                  .font(FONT_BOLD)
                  .fontSize(36)
                  .fillColor("#d0dbe8")
                  .text("\uD83D\uDCC4", MARGIN, imgAreaY + imgAreaH / 2 - 50, {
                    width: imgAreaW,
                    align: "center",
                    lineBreak: false,
                  });
                doc
                  .font(FONT)
                  .fontSize(11)
                  .fillColor("#666")
                  .text(att.fileName, MARGIN, imgAreaY + imgAreaH / 2 + 10, {
                    width: imgAreaW,
                    align: "center",
                    lineBreak: false,
                    ellipsis: true,
                  });
                doc
                  .font(FONT)
                  .fontSize(8)
                  .fillColor("#999")
                  .text(
                    "\u0647\u0630\u0627 \u0627\u0644\u0645\u0644\u0641 \u0644\u0627 \u064a\u0645\u0643\u0646 \u0639\u0631\u0636\u0647 \u0645\u0628\u0627\u0634\u0631\u0629\u064b \u0641\u064a PDF \u2014 This file type cannot be embedded in PDF",
                    MARGIN,
                    imgAreaY + imgAreaH / 2 + 30,
                    { width: imgAreaW, align: "center", lineBreak: false },
                  );
              }
            }
          }
        }
      }

      // ── FOOTER (last page) ────────────────────────────────────────────────
      const footerY = doc.page.height - MARGIN + 4;
      doc.rect(MARGIN, footerY - 6, CONTENT_W, 22).fill(BLUE);
      doc
        .font(FONT)
        .fontSize(7.5)
        .fillColor(GOLD)
        .text(
          `\u0642\u0631\u0637\u0628\u0629 \u0644\u0644\u062a\u0648\u0631\u064a\u062f\u0627\u062a | INFO@CORTOBA-SUPPLIES.COM | ${opts.exportDate}${opts.closeDate ? " | \u062a\u0627\u0631\u064a\u062e \u0627\u0644\u0625\u063a\u0644\u0627\u0642: " + opts.closeDate : ""} | \u062c\u0645\u064a\u0639 \u0627\u0644\u0642\u064a\u0645 \u0628\u0627\u0644\u062c\u0646\u064a\u0647 \u0627\u0644\u0645\u0635\u0631\u064a | \u0636.q.\u0645 14%`,
          MARGIN + 4,
          footerY + 2,
          { width: CONTENT_W - 8, align: "center", lineBreak: false },
        );

      doc.end();
    } catch (err) {
      settle(() => reject(err));
    }
  });
}
