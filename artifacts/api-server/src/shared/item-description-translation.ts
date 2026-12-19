/**
 * The Arabic second line for an item description, resolved once per payload.
 *
 * The translation lives on the item master (`description_translation`), keyed
 * by the item's part number. Every surface that prints an item description —
 * the quotation PDF, the sales invoice PDF, the supplier pricing page — needs
 * the same lookup, so it lives here instead of being copied into each route.
 *
 * Identity is the PART NUMBER, never the description text: a line is matched to
 * its item master row by part number, and a line without one simply gets no
 * translation. The stored description is never rewritten.
 */
import { db, itemMasterTable } from "@workspace/db";
import { and, eq, inArray } from "drizzle-orm";

/**
 * The same normalisation `item_master.part_no` is stored with (lower-case, the
 * separators a part number carries removed). Kept here rather than imported
 * from the item-master module so a PDF or a public page does not pull the
 * matching engine in behind it.
 */
export function normalizePartKey(partNo: string | null | undefined): string | null {
  const v = (partNo ?? "").toLowerCase().replace(/[\s\-_/.#]+/g, "");
  return v.length >= 3 ? v.slice(0, 128) : null;
}

/** Normalized part number → stored Arabic translation. */
export type TranslationByPart = Map<string, string>;

/**
 * Load the stored translations for a set of part numbers.
 *
 * Never throws: a failed lookup means the PDF or page prints without the second
 * line, which is the pre-existing behaviour, not a broken document.
 */
export async function loadDescriptionTranslationsByPart(
  partNos: Array<string | null | undefined>,
): Promise<TranslationByPart> {
  const wanted = [
    ...new Set(
      partNos
        .map((p) => normalizePartKey(p))
        .filter((p): p is string => typeof p === "string" && p.length >= 3),
    ),
  ];
  const byPart: TranslationByPart = new Map();
  if (!wanted.length) return byPart;
  try {
    const rows = await db
      .select({ partNo: itemMasterTable.partNo, t: itemMasterTable.descriptionTranslation })
      .from(itemMasterTable)
      .where(and(eq(itemMasterTable.status, "active"), inArray(itemMasterTable.partNo, wanted)));
    for (const row of rows) {
      const t = (row.t ?? "").trim();
      if (t && row.partNo) byPart.set(row.partNo, t);
    }
  } catch (err) {
    console.error("item description translation lookup failed", err);
  }
  return byPart;
}

/** The translation for one part number, or null. */
export function translationForPart(
  byPart: TranslationByPart,
  partNo: string | null | undefined,
): string | null {
  const key = normalizePartKey(partNo);
  if (!key) return null;
  return byPart.get(key) ?? null;
}
