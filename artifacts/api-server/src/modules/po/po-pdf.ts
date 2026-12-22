import PDFDocument from "pdfkit";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";
import { existsSync } from "fs";
import { activePoLines } from "./line-status";
import { netOfTax, round2 } from "../accounts/tax";

const VAT_RATE = 0.14; // Egyptian standard VAT 14%
const VAT_PCT = 14; // the same rate as a percentage, as `tax_settings` stores it

export interface PoPdfOptions {
  poNo: string;
  poDate?: string | null;
  supplierName: string;
  contactPerson?: string | null;
  receiverName?: string | null;
  receiverPhone?: string | null;
  employeeName: string;
  employeePhone?: string | null;
  notes?: string | null;
  items: Array<{
    lineItem?: string | null;
    /** The Item Code (كود الصنف) — beside the description, never instead of it. */
    itemCode?: string | null;
    partNo?: string | null;
    description: string;
    /** Stored Arabic translation of `description`; drawn as a second line in the same cell. */
    descriptionTranslation?: string | null;
    qty?: string | number | null;
    uom?: string | null;
    unitPrice?: string | number | null;
    taxIncluded?: boolean;
    lineStatus?: string | null;
  }>;
}

// ─── RTL helper ─────────────────────────────────────────────────────────────
const ARABIC_RE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;

function rtl(text: string): string {
  if (!text) return text;
  const trimmed = text.trim();
  if (!ARABIC_RE.test(trimmed)) return trimmed;
  const words = trimmed.split(/\s+/);
  if (words.length <= 1) return trimmed;
  return words.reverse().join(" ");
}

function formatDate(d?: string | null): string {
  try {
    const dt = new Date(d ?? new Date().toISOString());
    if (isNaN(dt.getTime())) return d ?? "";
    const dd = String(dt.getDate()).padStart(2, "0");
    const mm = String(dt.getMonth() + 1).padStart(2, "0");
    return `${dd}/${mm}/${dt.getFullYear()}`;
  } catch {
    return d ?? "";
  }
}

function fmt(v: string | number | null | undefined): string {
  if (v == null || v === "") return "—";
  const s = String(v).trim();
  if (!s) return "—";
  if (/^-?\d+(\.\d+)?$/.test(s)) return s.replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
  return s;
}

function fmtMoney(n: number): string {
  return n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/**
 * One printed line's money, on a VAT-exclusive basis.
 *
 * The document prints every line WITHOUT VAT and adds VAT back only on the
 * lines whose stored price carries it (Ahmed, 23 Dec 2026): the price column,
 * the «الإجمالي» column, the subtotal, the VAT row and the grand total are all
 * built from these numbers, so they cannot disagree with each other or with
 * each line's own tax flag.
 */
export interface PoLineMoney {
  qty: number;
  /** The stored unit price, untouched (VAT-inclusive when `hasTax`). */
  grossUnitPrice: number;
  hasTax: boolean;
  /** Unit price as printed: always VAT-exclusive. */
  netUnitPrice: number;
  /** qty × netUnitPrice — the value the «الإجمالي» column carries. */
  net: number;
  /** VAT to add back for this line; 0 when the line's price carries none. */
  vat: number;
}

export function poLineMoney(
  item: { qty?: string | number | null; unitPrice?: string | number | null; taxIncluded?: boolean },
  vatRatePct: number = VAT_PCT,
): PoLineMoney {
  const qty = parseFloat(String(item.qty ?? 0)) || 0;
  const grossUnitPrice = parseFloat(String(item.unitPrice ?? 0)) || 0;
  const hasTax = !!item.taxIncluded;
  const netUnitPrice = round2(netOfTax(grossUnitPrice, hasTax, vatRatePct));
  const net = round2(qty * netUnitPrice);
  const gross = round2(qty * grossUnitPrice);
  const vat = hasTax ? round2(gross - net) : 0;
  return { qty, grossUnitPrice, hasTax, netUnitPrice, net, vat };
}

/** The three numbers at the bottom of the document, summed line by line. */
export function poTotals(
  items: PoPdfOptions["items"],
  vatRatePct: number = VAT_PCT,
): { subtotal: number; vat: number; total: number } {
  let subtotal = 0;
  let vat = 0;
  for (const item of items) {
    const m = poLineMoney(item, vatRatePct);
    subtotal += m.net;
    vat += m.vat;
  }
  subtotal = round2(subtotal);
  vat = round2(vat);
  return { subtotal, vat, total: round2(subtotal + vat) };
}

// The bundle resolves `assets/` beside the entry module; running from source
// the module sits two levels deeper, so fall back to `src/assets`. Without this
// a source run (tests, probes) throws ENOENT instead of rendering.
function assetPath(rel: string): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const bundled = resolve(here, rel);
  if (existsSync(bundled)) return bundled;
  return resolve(here, "../..", rel);
}

function getFontPath(): string {
  return assetPath("assets/fonts/Amiri-Regular.ttf");
}

function getLogoPath(): string {
  return assetPath("assets/logo.png");
}

export function generatePoPdf(opts: PoPdfOptions): Promise<Buffer> {
  // A cancelled line is not part of the order. Filtering HERE (not only at the
  // call sites) means every current and future caller prints the same document:
  // the row loop and the totals loop both read this one list, so a line can
  // never appear in the table but be missing from the total (or vice versa).
  const items = activePoLines(opts.items);
  return new Promise((resolvePromise, reject) => {
    try {
      const fontPath = getFontPath();
      const logoPath = getLogoPath();
      const hasLogo = existsSync(logoPath);

      const doc = new PDFDocument({
        size: "A4",
        margins: { top: 0, bottom: 0, left: 0, right: 0 },
        autoFirstPage: true,
        compress: false,
        // Buffered so the footer ("Page X of Y") can be written on every page
        // once the total is known.
        bufferPages: true,
      });

      const chunks: Buffer[] = [];
      let settled = false;
      const settle = (fn: () => void) => {
        if (!settled) {
          settled = true;
          fn();
        }
      };
      doc.on("data", (c: Buffer) => chunks.push(c));
      doc.on("end", () => settle(() => resolvePromise(Buffer.concat(chunks))));
      doc.on("error", (e: Error) => settle(() => reject(e)));

      doc.registerFont("Amiri", fontPath);

      const PAGE_W = doc.page.width;
      const M = 28;
      const CW = PAGE_W - M * 2;
      const BLUE = "#1a3a5c";
      const GOLD = "#c8a84b";
      const LGREY = "#eef2f7";

      const poDate = formatDate(opts.poDate);

      // Page geometry. Rows are measured before they are drawn and a new page is
      // started explicitly when one does not fit; PDFKit's automatic page breaks
      // are never relied on (see rfq-pdf.ts for the failure this prevents: a row
      // split across pages, one page per few lines).
      const PAGE_H = doc.page.height;
      const CONT_HDR_H = 34;
      const BOTTOM_RESERVE = 70;
      const CONTENT_BOTTOM = PAGE_H - BOTTOM_RESERVE;
      const FOOTER_Y = PAGE_H - 58;

      // ════════════════════════════════════════════════════════════════
      // HEADER
      // ════════════════════════════════════════════════════════════════
      const HDR_H = 88;
      doc.rect(0, 0, PAGE_W, HDR_H).fill(BLUE);
      doc.rect(0, HDR_H - 3, PAGE_W, 3).fill(GOLD);

      const TITLE_X = PAGE_W / 2;
      const TITLE_W = PAGE_W / 2 - M;

      doc
        .font("Amiri")
        .fontSize(24)
        .fillColor("#ffffff")
        .text(rtl("أمر شراء"), TITLE_X, 14, { width: TITLE_W, align: "right", lineBreak: false });
      doc
        .font("Amiri")
        .fontSize(9)
        .fillColor(GOLD)
        .text("PURCHASE ORDER", TITLE_X, 48, { width: TITLE_W, align: "right", lineBreak: false });
      doc.font("Amiri").fontSize(8).fillColor("#aaccee").text(`رقم: ${opts.poNo}`, TITLE_X, 63, {
        width: TITLE_W,
        align: "right",
        lineBreak: false,
      });

      const LOGO_SIZE = 52;
      const LOGO_X = M;
      const LOGO_Y = (HDR_H - LOGO_SIZE) / 2;
      const CO_TEXT_X = M + LOGO_SIZE + 8;
      const CO_TEXT_W = PAGE_W / 2 - LOGO_SIZE - M - 16;

      if (hasLogo) {
        doc.image(logoPath, LOGO_X, LOGO_Y, {
          width: LOGO_SIZE,
          height: LOGO_SIZE,
          fit: [LOGO_SIZE, LOGO_SIZE],
        });
      } else {
        doc.roundedRect(LOGO_X, LOGO_Y, LOGO_SIZE, LOGO_SIZE, 6).fill(GOLD);
        doc
          .font("Amiri")
          .fontSize(22)
          .fillColor(BLUE)
          .text("ق", LOGO_X, LOGO_Y + LOGO_SIZE / 2 - 14, {
            width: LOGO_SIZE,
            align: "center",
            lineBreak: false,
          });
      }

      doc.font("Amiri").fontSize(11).fillColor(GOLD).text(rtl("قرطبة للتوريدات"), CO_TEXT_X, 12, {
        width: CO_TEXT_W,
        align: "left",
        lineBreak: false,
      });
      doc.font("Amiri").fontSize(8).fillColor("#c0d8f0").text("CORTOBA SUPPLIES", CO_TEXT_X, 30, {
        width: CO_TEXT_W,
        align: "left",
        lineBreak: false,
      });
      doc
        .font("Amiri")
        .fontSize(7)
        .fillColor("#8aaec8")
        .text(rtl("ش.الإسكندرية - برج نجمة مطروح، الدور الرابع"), CO_TEXT_X, 46, {
          width: CO_TEXT_W,
          align: "left",
          lineBreak: false,
        });
      doc
        .font("Amiri")
        .fontSize(7)
        .fillColor("#8aaec8")
        .text(rtl("مرسي مطروح  |  ت: 432-972-587"), CO_TEXT_X, 59, {
          width: CO_TEXT_W,
          align: "left",
          lineBreak: false,
        });
      doc
        .font("Amiri")
        .fontSize(7)
        .fillColor("#8aaec8")
        .text("INFO@CORTOBA-SUPPLIES.COM", CO_TEXT_X, 72, {
          width: CO_TEXT_W,
          align: "left",
          lineBreak: false,
        });

      // ════════════════════════════════════════════════════════════════
      // INFO BAND
      // ════════════════════════════════════════════════════════════════
      const IY = HDR_H;
      const IH = 50;
      doc.rect(0, IY, PAGE_W, IH).fill(LGREY);

      const infoCells = [
        { label: rtl("رقم أمر الشراء"), value: opts.poNo },
        { label: rtl("تاريخ الإصدار"), value: poDate },
      ];
      const cellW = CW / infoCells.length;

      infoCells.forEach((cell, i) => {
        const cx = M + (infoCells.length - 1 - i) * cellW;
        doc
          .font("Amiri")
          .fontSize(7.5)
          .fillColor("#7a90a8")
          .text(cell.label, cx, IY + 7, { width: cellW, align: "center", lineBreak: false });
        doc
          .font("Amiri")
          .fontSize(12)
          .fillColor(BLUE)
          .text(cell.value, cx, IY + 24, { width: cellW, align: "center", lineBreak: false });
      });

      // ════════════════════════════════════════════════════════════════
      // BODY
      // ════════════════════════════════════════════════════════════════
      let y = IY + IH + 12;

      const supplierLine = opts.contactPerson
        ? `${opts.supplierName} — ${opts.contactPerson}`
        : opts.supplierName;

      doc
        .font("Amiri")
        .fontSize(8.5)
        .fillColor("#8899aa")
        .text(rtl("إلى المورّد:"), M, y, { width: CW, align: "right", lineBreak: false });
      y += 15;

      doc
        .font("Amiri")
        .fontSize(14)
        .fillColor(BLUE)
        .text(rtl(supplierLine), M, y, { width: CW, align: "right", lineBreak: false });
      y += 24;

      doc
        .font("Amiri")
        .fontSize(9.5)
        .fillColor("#555555")
        .text(
          rtl(
            "يسرنا إحاطتكم بأننا نرغب في الشراء منكم وفقاً للأصناف والكميات المدرجة أدناه، ونرجو التكرم بتوريدها في أقرب وقت ممكن.",
          ),
          M,
          y,
          { width: CW, align: "right" },
        );
      y += 28;

      // ════════════════════════════════════════════════════════════════
      // ITEMS TABLE
      // Columns (RTL reading order, right→left):
      //   # | كود الصنف | رقم القطعة | الوصف | الكمية | الوحدة | سعر الوحدة | ض.ق.م | الإجمالي
      // Physical order (left→right):
      //   الإجمالي | ض.ق.م | سعر الوحدة | الوحدة | الكمية | الوصف | رقم القطعة | كود الصنف | #
      // «الإجمالي» sits at the left edge and carries the line's own value; both
      // money columns print net of VAT.
      // ════════════════════════════════════════════════════════════════
      const C_NUM = 26;
      const C_PART = 70;
      const C_CODE = 86;
      const C_QTY = 44;
      const C_UOM = 40;
      const C_PRICE = 64;
      const C_TOTAL = 70;
      const C_TAX = 46; // "+ ض.ق.م" badge column
      const C_DESC = CW - C_NUM - C_PART - C_CODE - C_QTY - C_UOM - C_PRICE - C_TOTAL - C_TAX;

      const colWArr = [C_NUM, C_CODE, C_PART, C_DESC, C_QTY, C_UOM, C_PRICE, C_TAX, C_TOTAL];
      const colLbls = [
        "#",
        rtl("كود الصنف"),
        rtl("رقم القطعة"),
        rtl("الوصف"),
        rtl("الكمية"),
        rtl("الوحدة"),
        rtl("سعر الوحدة"),
        rtl("ض.ق.م"),
        rtl("الإجمالي"),
      ];

      function colX(idx: number): number {
        let x = M + CW;
        for (let k = 0; k <= idx; k++) x -= colWArr[k];
        return x;
      }

      const ROW_H = 22;
      const ROW_PAD_V = 6;
      const FONT_SIZE = 9;
      const TR_FONT_SIZE = 7;

      function drawTableHeader(at: number): number {
        doc.rect(M, at, CW, ROW_H).fill(BLUE);
        colLbls.forEach((lbl, i) => {
          doc
            .font("Amiri")
            .fontSize(FONT_SIZE - 0.5)
            .fillColor("#ffffff")
            .text(lbl, colX(i) + 2, at + 6, {
              width: colWArr[i] - 4,
              align: "center",
              lineBreak: false,
            });
        });
        return at + ROW_H;
      }

      // Slim header for pages after the first: keeps the PO number visible.
      function drawContinuationHeader(): number {
        doc.rect(0, 0, PAGE_W, CONT_HDR_H).fill(BLUE);
        doc.rect(0, CONT_HDR_H - 2, PAGE_W, 2).fill(GOLD);
        doc
          .font("Amiri")
          .fontSize(11)
          .fillColor("#ffffff")
          .text(rtl("أمر شراء — تابع"), M, 11, { width: CW, align: "right", lineBreak: false });
        doc
          .font("Amiri")
          .fontSize(8)
          .fillColor("#aaccee")
          .text(`PO: ${opts.poNo}`, M, 12, { width: CW, align: "left", lineBreak: false });
        return CONT_HDR_H + 10;
      }

      // Start a new page when `height` would not fit above the footer band.
      function ensureSpace(height: number): void {
        if (y + height <= CONTENT_BOTTOM) return;
        doc.addPage();
        y = drawContinuationHeader();
        y = drawTableHeader(y);
      }

      ensureSpace(ROW_H * 2); // never start the table at the very bottom
      y = drawTableHeader(y);

      // Data rows
      items.forEach((item, idx) => {
        const descText = rtl(item.description);
        const descWidth = colWArr[3] - 6;
        // Measure with the exact options the text is drawn with, so the height
        // that sizes the row is the height that appears on the page.
        const descOpts = { width: descWidth, align: "right" as const, lineBreak: true as const };

        doc.font("Amiri").fontSize(FONT_SIZE);
        const descTextH = doc.heightOfString(descText, descOpts);
        // The translation is a second line under the original, same cell,
        // smaller and lighter. It grows the row, it never replaces the original.
        const trRaw = (item.descriptionTranslation ?? "").trim();
        const trText = trRaw ? rtl(trRaw) : "";
        const trH = trText
          ? doc.font("Amiri").fontSize(TR_FONT_SIZE).heightOfString(trText, descOpts)
          : 0;
        const rowH = Math.max(ROW_H, ROW_PAD_V + descTextH + (trText ? trH + 2 : 0) + ROW_PAD_V);
        ensureSpace(rowH);

        const bg = idx % 2 === 0 ? "#ffffff" : "#f4f7fb";
        doc.rect(M, y, CW, rowH).fill(bg).stroke("#d8e2ee");

        // Line money, VAT-exclusive. The price column and the «الإجمالي» column
        // both print net of VAT; the badge marks the lines whose VAT is added
        // back in the totals block below.
        const m = poLineMoney(item);
        const hasTax = m.hasTax;
        const priceText = m.grossUnitPrice > 0 ? fmtMoney(m.netUnitPrice) : fmt(item.unitPrice);

        const vals: string[] = [
          String(idx + 1),
          fmt(item.itemCode),
          fmt(item.partNo),
          descText,
          fmt(item.qty),
          fmt(item.uom),
          priceText,
          "", // tax badge drawn separately
          m.net > 0 ? fmtMoney(m.net) : "—",
        ];

        // Where the description actually ended on the page. pdfkit moves its own
        // cursor as it draws, so this is the truth; the pre-measurement above
        // only decides the row height. Reading it back is what keeps the Arabic
        // line from landing on top of the English one.
        let descBottom = y + ROW_PAD_V + descTextH;

        vals.forEach((v, i) => {
          if (i === 7) return; // drawn separately below
          const isDesc = i === 3;
          const cellY = isDesc ? y + ROW_PAD_V : y + (rowH - FONT_SIZE) / 2 - 1;
          doc
            .font("Amiri")
            .fontSize(FONT_SIZE)
            .fillColor("#2c3e50")
            .text(
              v,
              colX(i) + 3,
              cellY,
              isDesc ? descOpts : { width: colWArr[i] - 6, align: "center" },
            );
          if (isDesc) descBottom = doc.y;
        });

        // The translation line, directly under the original description.
        if (trText) {
          doc
            .font("Amiri")
            .fontSize(TR_FONT_SIZE)
            .fillColor("#5b6b7c")
            .text(trText, colX(3) + 3, descBottom + 2, descOpts);
          doc.fillColor("#2c3e50").fontSize(FONT_SIZE);
        }

        // Tax badge: this line's price carries VAT, so VAT is added back for it
        // (and only for it) in the totals block.
        if (hasTax) {
          const badgeX = colX(7) + 4;
          const badgeW = colWArr[7] - 8;
          const badgeH = 13;
          const badgeY = y + (rowH - badgeH) / 2;
          doc.roundedRect(badgeX, badgeY, badgeW, badgeH, 3).fill("#e8f5e9");
          doc
            .font("Amiri")
            .fontSize(7)
            .fillColor("#2e7d32")
            .text(rtl("+ ض.ق.م"), badgeX, badgeY + 2.5, {
              width: badgeW,
              align: "center",
              lineBreak: false,
            });
        } else {
          // dash
          doc
            .font("Amiri")
            .fontSize(FONT_SIZE)
            .fillColor("#aaaaaa")
            .text("—", colX(7) + 3, y + (rowH - FONT_SIZE) / 2 - 1, {
              width: colWArr[7] - 6,
              align: "center",
              lineBreak: false,
            });
        }

        y += rowH;
      });

      // ════════════════════════════════════════════════════════════════
      // TOTALS SECTION — every number below is summed line by line from
      // `poLineMoney`, so the tax block follows each line's own tax flag:
      //   net (printed)      = qty × netOfTax(unit price)
      //   VAT                = the VAT embedded in the tax-carrying lines only
      //   الإجمالي الكلي    = net + VAT
      // ════════════════════════════════════════════════════════════════
      const totals = poTotals(items);

      const TOTALS_W = 220;
      // Left side of the page, as Ahmed asked (23 Dec).
      const TOTALS_X = M;
      const T_ROW_H = 20;
      y += 4;

      type TotalRow = { label: string; value: string; bold?: boolean; highlight?: boolean };
      const totalRows: TotalRow[] = [];

      if (totals.vat > 0) {
        totalRows.push({ label: rtl("الإجمالي قبل الضريبة"), value: fmtMoney(totals.subtotal) });
        totalRows.push({
          label: `${rtl("ضريبة القيمة المضافة")} (${VAT_PCT}%)`,
          value: fmtMoney(totals.vat),
        });
      }
      totalRows.push({
        label: rtl("الإجمالي الكلي"),
        value: fmtMoney(totals.total),
        bold: true,
        highlight: true,
      });

      ensureSpace(totalRows.length * T_ROW_H + 8);

      // Say it on the document itself: the printed prices are net. It shares the
      // totals band's first line, to the right of the block, so it costs the page
      // no height — a line of its own pushed the receiver box onto a second,
      // otherwise empty page.
      doc
        .font("Amiri")
        .fontSize(7.5)
        .fillColor("#8899aa")
        .text(
          rtl(
            "الأسعار المعروضة بدون ضريبة القيمة المضافة — تُضاف الضريبة على البنود المعلَّمة فقط",
          ),
          TOTALS_X + TOTALS_W + 10,
          y + 6,
          { width: CW - TOTALS_W - 20, align: "right", lineBreak: false },
        );

      for (const row of totalRows) {
        const bg = row.highlight ? BLUE : row.bold ? LGREY : "#ffffff";
        const fg = row.highlight ? "#ffffff" : row.bold ? BLUE : "#333333";

        doc.rect(TOTALS_X, y, TOTALS_W, T_ROW_H).fill(bg).stroke("#d8e2ee");

        // Label (right side)
        doc
          .font("Amiri")
          .fontSize(9)
          .fillColor(fg)
          .text(row.label, TOTALS_X + 4, y + (T_ROW_H - 9) / 2, {
            width: TOTALS_W - 70,
            align: "right",
            lineBreak: false,
          });

        // Value (left side)
        doc
          .font("Amiri")
          .fontSize(row.bold ? 10 : 9)
          .fillColor(row.highlight ? GOLD : fg)
          .text(row.value, TOTALS_X + TOTALS_W - 70, y + (T_ROW_H - 9) / 2, {
            width: 66,
            align: "center",
            lineBreak: false,
          });

        y += T_ROW_H;
      }

      y += 4;

      // ════════════════════════════════════════════════════════════════
      // RECEIVER BOX
      // ════════════════════════════════════════════════════════════════
      if (opts.receiverName || opts.receiverPhone) {
        y += 8;
        const RH = 46;
        ensureSpace(RH);
        doc.rect(M, y, CW, RH).fill("#f0f5fa");
        doc.rect(M + CW - 4, y, 4, RH).fill(GOLD);

        doc
          .font("Amiri")
          .fontSize(8.5)
          .fillColor("#7a90a8")
          .text(rtl("المندوب المستلم:"), M + 6, y + 7, {
            width: CW - 18,
            align: "right",
            lineBreak: false,
          });

        const receiverLine = [opts.receiverName, opts.receiverPhone]
          .filter(Boolean)
          .join("   |   ");
        doc
          .font("Amiri")
          .fontSize(10.5)
          .fillColor("#2c3e50")
          .text(rtl(receiverLine), M + 6, y + 24, {
            width: CW - 18,
            align: "right",
            lineBreak: false,
          });
        y += RH;
      }

      // ════════════════════════════════════════════════════════════════
      // NOTES
      // ════════════════════════════════════════════════════════════════
      if (opts.notes?.trim()) {
        y += 10;
        const NH = 46;
        ensureSpace(NH);
        doc.rect(M, y, CW, NH).fill("#f0f5fa");
        doc.rect(M + CW - 4, y, 4, NH).fill(BLUE);
        doc
          .font("Amiri")
          .fontSize(8.5)
          .fillColor("#7a90a8")
          .text(rtl("ملاحظات:"), M + 6, y + 7, {
            width: CW - 18,
            align: "right",
            lineBreak: false,
          });
        doc
          .font("Amiri")
          .fontSize(10.5)
          .fillColor("#2c3e50")
          .text(rtl(opts.notes.trim()), M + 6, y + 24, {
            width: CW - 18,
            align: "right",
            lineBreak: false,
          });
        y += NH;
      }

      // ════════════════════════════════════════════════════════════════
      // FOOTER
      // ════════════════════════════════════════════════════════════════
      // Footer on every page, with the page number.
      const contactParts = [
        opts.employeeName ? rtl(opts.employeeName) : null,
        opts.employeePhone ?? null,
        "INFO@CORTOBA-SUPPLIES.COM",
      ].filter(Boolean);
      const contact = contactParts.join("   |   ");

      const range = doc.bufferedPageRange();
      for (let pi = 0; pi < range.count; pi++) {
        doc.switchToPage(range.start + pi);
        doc.rect(M, FOOTER_Y, CW, 1.5).fill(GOLD);
        doc
          .font("Amiri")
          .fontSize(9.5)
          .fillColor("#555555")
          .text(contact, M, FOOTER_Y + 8, { width: CW, align: "center", lineBreak: false });
        doc
          .font("Amiri")
          .fontSize(7.5)
          .fillColor("#999999")
          .text(
            rtl("ش.الإسكندرية - برج نجمة مطروح، الدور الرابع - مرسي مطروح") +
              "   |   ت: 432-972-587   |   س-ت: 21618",
            M,
            FOOTER_Y + 24,
            { width: CW, align: "center", lineBreak: false },
          );
        doc
          .font("Amiri")
          .fontSize(7)
          .fillColor("#aaaaaa")
          .text(rtl("قرطبة للتوريدات") + " — CORTOBA SUPPLIES", M, FOOTER_Y + 38, {
            width: CW / 2,
            align: "left",
            lineBreak: false,
          });
        doc
          .font("Amiri")
          .fontSize(7)
          .fillColor("#aaaaaa")
          .text(`Page ${pi + 1} of ${range.count}`, M + CW / 2, FOOTER_Y + 38, {
            width: CW / 2,
            align: "right",
            lineBreak: false,
          });
      }

      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}
