/**
 * Item master + UNSPSC coding — السجل الموحّد للبنود وكودها
 *
 * An item's code is `<UNSPSC commodity code>.<4-digit suffix>`, e.g.
 * 44103103.0001. The UNSPSC part is the item's classification; the suffix makes
 * the ITEM unique, because two different items must never share a code. The
 * suffix is allocated per UNSPSC code, so one commodity keeps a tidy block.
 *
 * ── Where the format lives ───────────────────────────────────────────────────
 * `ITEM_CODE_FORMAT` is the only place prefix/separator/padding/pattern exist,
 * and `formatItemCode()` is the only formatter. The code is stored as TEXT, so a
 * later format change never rewrites stored codes.
 *
 * ── Review before commit (Ahmed's rule) ──────────────────────────────────────
 * A match is a PROPOSAL, never a write. A new item is created with
 * status='pending', its proposed UNSPSC code, the shortlist and scores the search
 * produced, and the line text it came from. Only `approveItemMaster()` promotes
 * it to 'active' and allocates the suffix. Nothing in this module assigns a code
 * on its own.
 *
 * ── Matching: search, score, shortlist, then choose ──────────────────────────
 *   1. Normalise the line (the classifier's own normaliser) and expand Arabic /
 *      English vocabulary through the synonym layer below.
 *   2. Search the UNSPSC catalogue on description tokens, part number and brand.
 *   3. Score every candidate; a single clear winner is proposed directly.
 *   4. Two or more plausible candidates go to the model, which may only pick
 *      from the returned shortlist; the shortlist is stored on the pending row
 *      so the choice is auditable.
 *
 * Uniqueness is enforced by the database (unique code, unique normalised
 * description), not by this code alone.
 */
import {
  db,
  itemMasterTable,
  itemMasterAliasTable,
  unspscCodeTable,
  unspscCodeSeqTable,
  customerRfqItemsTable,
} from "@workspace/db";
import { and, desc, eq, ilike, isNotNull, isNull, or, sql } from "drizzle-orm";
import { normalizeText } from "./classification";
import { PART_NUMBER_PLACEHOLDERS } from "./item-identity";
import { matchItemWithModel, type MatchCandidate } from "./item-match-model";
import { classificationIdentityKey } from "./item-identity";
import { logger } from "../../shared/logger";

// ── The one place the code format is defined ─────────────────────────────────
export interface ItemCodeFormat {
  /** Separator between the UNSPSC code and the item suffix. */
  separator: string;
  /** Zero-padding width of the suffix. */
  padding: number;
  /** First suffix handed out for a UNSPSC code. */
  startAt: number;
  /** Full override for a format the fields cannot express. */
  pattern?: (unspsc: string, seq: number) => string;
}

export const ITEM_CODE_FORMAT: ItemCodeFormat = {
  separator: ".",
  padding: 4,
  startAt: 1,
};

/** Render one code. The ONLY formatter in the app. */
export function formatItemCode(
  unspsc: string,
  seq: number,
  fmt: ItemCodeFormat = ITEM_CODE_FORMAT,
): string {
  if (fmt.pattern) return fmt.pattern(unspsc, seq);
  return `${unspsc}${fmt.separator}${String(seq).padStart(fmt.padding, "0")}`;
}

// ── Synonym layer ────────────────────────────────────────────────────────────
// UNSPSC titles are English. A line that says «قاطع» or «كابل» scores nothing
// against them without this map, so the Arabic wording is expanded into the
// English procurement terms a buyer would use. Deliberately small and editable:
// it is data, not logic, and a reviewer's correction belongs here over time.
const TERM_SYNONYMS: Record<string, string[]> = {
  كابل: ["cable"],
  كابلات: ["cable"],
  سلك: ["wire"],
  اسلاك: ["wire"],
  قاطع: ["circuit breaker", "breaker"],
  قواطع: ["circuit breaker", "breaker"],
  مفتاح: ["switch"],
  لمبة: ["lamp", "bulb"],
  لمبات: ["lamp", "bulb"],
  اضاءة: ["lighting", "lamp"],
  انارة: ["lighting"],
  محول: ["transformer"],
  محولات: ["transformer"],
  مروحة: ["fan"],
  مضخة: ["pump"],
  طلمبة: ["pump"],
  صمام: ["valve"],
  فلتر: ["filter"],
  مرشح: ["filter"],
  ماسورة: ["pipe"],
  مواسير: ["pipe"],
  انبوب: ["tube", "pipe"],
  صامولة: ["nut"],
  برغي: ["bolt", "screw"],
  مسمار: ["screw", "nail"],
  وردة: ["washer"],
  صفيحة: ["plate"],
  زاوية: ["angle"],
  حديد: ["steel", "iron"],
  صلب: ["steel"],
  نحاس: ["copper"],
  المنيوم: ["aluminium", "aluminum"],
  عازل: ["insulation", "insulator"],
  شريط: ["tape", "strip"],
  لاصق: ["adhesive", "tape"],
  دهان: ["paint"],
  بوية: ["paint"],
  زيت: ["oil"],
  شحم: ["grease", "lubricant"],
  خرطوم: ["hose"],
  وصلة: ["fitting", "connector"],
  موصل: ["connector", "conductor"],
  مأخذ: ["socket", "outlet"],
  فيش: ["plug"],
  لوحة: ["panel", "board"],
  كونتاكتور: ["contactor"],
  ريلاي: ["relay"],
  حساس: ["sensor"],
  مستشعر: ["sensor"],
  عداد: ["meter", "counter"],
  بطارية: ["battery"],
  شاحن: ["charger"],
  كاميرا: ["camera"],
  كمبيوتر: ["computer"],
  طابعة: ["printer"],
  ورق: ["paper"],
  حبر: ["ink", "toner"],
  كرسي: ["chair"],
  مكتب: ["desk", "office"],
  دولاب: ["cabinet"],
  خزانة: ["cabinet", "locker"],
  قفل: ["lock"],
  مفتاح_ربط: ["wrench"],
  عدة: ["tool", "kit"],
  ادوات: ["tools"],
  مطرقة: ["hammer"],
  منشار: ["saw"],
  مثقاب: ["drill"],
  مسامير: ["screws", "nails"],
  قفازات: ["gloves"],
  خوذة: ["helmet"],
  حذاء: ["shoe", "boot"],
  زي: ["uniform"],
  تنظيف: ["cleaning"],
  صابون: ["soap"],
  معقم: ["disinfectant"],
  نفايات: ["waste", "trash"],
  نقل: ["transport"],
  صيانة: ["maintenance"],
  تدريب: ["training"],
};

/** Folded description + the English terms the synonyms add. */
export function normalizeItemDescription(description: string | null | undefined): string | null {
  const plain = normalizeText(description ?? "").trim();
  if (!plain) return null;
  const signature = classificationIdentityKey({ description });
  return (signature ? signature.replace(/^d:/, "") : plain).slice(0, 512);
}

export function normalizePartNumber(partNo: string | null | undefined): string | null {
  const v = (partNo ?? "").toLowerCase().replace(/[\s\-_/.#]+/g, "");
  return v.length >= 3 ? v.slice(0, 128) : null;
}

/** The English search terms a line contributes, synonyms included. */
export function searchTerms(raw: string, brand?: string | null): string[] {
  const base = normalizeText(raw ?? "").toLowerCase();
  const terms = new Set<string>();
  for (const word of base.split(/\s+/)) {
    if (word.length >= 3) terms.add(word);
    for (const [ar, en] of Object.entries(TERM_SYNONYMS)) {
      if (word.includes(ar)) en.forEach((t) => terms.add(t));
    }
  }
  if (brand) {
    for (const w of normalizeText(brand).toLowerCase().split(/\s+/)) {
      if (w.length >= 3) terms.add(w);
    }
  }
  return [...terms].slice(0, 12);
}

// ── Types ────────────────────────────────────────────────────────────────────
export interface ItemMasterInput {
  customerRfqItemId: number;
  description?: string | null;
  partNo?: string | null;
  lineItem?: string | null;
  uom?: string | null;
  brand?: string | null;
  categoryId?: number | null;
}

export interface ShortlistEntry {
  code: string;
  title: string;
  score: number;
}

export interface Proposal {
  itemMasterId: number;
  status: "pending" | "active";
  proposedUnspscCode: string | null;
  shortlist: ShortlistEntry[];
  matchedBy: "alias" | "description" | "search" | "model" | "model-review" | "existing" | "catalog";
  code: string | null;
}

/** Below this score a candidate is not plausible; above it, one candidate wins. */
const SCORE_WIN = 6;
const SCORE_PLAUSIBLE = 3;

// ── Search ───────────────────────────────────────────────────────────────────
/**
 * Search the catalogue and score it. Tokens are weighted: a title that contains
 * a whole multi-word term scores higher than one that contains a single word,
 * and the count of distinct matched terms decides the rest.
 */
export async function searchUnspsc(
  raw: string,
  opts: { brand?: string | null; limit?: number } = {},
): Promise<ShortlistEntry[]> {
  const terms = searchTerms(raw, opts.brand);
  if (terms.length === 0) return [];
  const patterns = terms.map((t) => `%${t}%`);
  const rows = await db
    .select({ code: unspscCodeTable.code, title: unspscCodeTable.title })
    .from(unspscCodeTable)
    .where(
      sql`${unspscCodeTable.title} ILIKE ANY (${sql.raw(`ARRAY[${patterns.map((p) => `'${p.replace(/'/g, "''")}'`).join(",")}]::text[]`)})`,
    )
    .limit(400);

  const scored: ShortlistEntry[] = [];
  for (const row of rows) {
    const title = row.title.toLowerCase();
    let score = 0;
    for (const term of terms) {
      if (term.includes(" ") && title.includes(term)) score += 4;
      else if (title.includes(term)) score += term.length >= 6 ? 2 : 1;
    }
    if (score > 0) scored.push({ code: row.code, title: row.title, score });
  }
  scored.sort((a, b) => b.score - a.score || a.code.localeCompare(b.code));
  return scored.slice(0, opts.limit ?? 8);
}

// ── Resolution (proposal only, never a write of a code) ──────────────────────
export async function resolveItemMaster(input: ItemMasterInput): Promise<Proposal | null> {
  const normalized = normalizeItemDescription(input.description);
  const partNo = normalizePartNumber(input.partNo);
  if (!normalized && !partNo) return null;

  // A known item: part number first (the strongest identity), then description.
  const known =
    (partNo ? await findByAlias(partNo) : null) ?? (await findByDescription(normalized));
  if (known) {
    await touchMaster(known.itemMasterId, input);
    return {
      itemMasterId: known.itemMasterId,
      status: known.status === "active" ? "active" : "pending",
      proposedUnspscCode: known.proposedUnspscCode ?? null,
      shortlist: [],
      matchedBy: partNo ? "alias" : "description",
      code: known.code ?? null,
    };
  }

  // The catalogue the coding screen already searches. A line whose item is
  // already in the master WITH a code takes that code at ENTRY — the same link
  // the picker's «صنف موجود» path writes, only without the click. This is the
  // step that was missing: exact alias/description alone missed every line
  // worded slightly differently from the row it belongs to (the same item was
  // sitting in the catalogue as an active, coded row). Only an unambiguous hit
  // links; anything less falls through to the model, then to a pending proposal.
  const catalogHit = await matchActiveCatalog(input.description, input.partNo).catch((err) => {
    logger.warn({ err }, "item-master: catalogue match failed (falling through)");
    return null;
  });
  if (catalogHit) {
    await touchMaster(catalogHit.itemMasterId, input);
    return {
      itemMasterId: catalogHit.itemMasterId,
      status: "active",
      proposedUnspscCode: null,
      shortlist: [],
      matchedBy: "catalog",
      code: catalogHit.code,
    };
  }

  // Nothing matched exactly. Before a second row can exist for the same
  // physical item worded differently, ask the model whether the line IS one of
  // the items the master already holds. A confident match attaches the line to
  // that item; an unsure answer — or no answer at all because the model is down
  // — goes to the review queue (a pending row with a note) and never silently
  // creates a duplicate.
  const candidates = await findItemCandidates(input.description ?? input.partNo ?? "", 8);
  if (candidates.length) {
    const verdict = await matchItemWithModel({
      description: input.description,
      partNo: input.partNo,
      candidates,
    });
    if (verdict && verdict.itemMasterId != null && verdict.confident) {
      await touchMaster(verdict.itemMasterId, input);
      const hit = candidates.find((c) => c.id === verdict.itemMasterId);
      return {
        itemMasterId: verdict.itemMasterId,
        status: "active",
        proposedUnspscCode: null,
        shortlist: [],
        matchedBy: "model",
        code: hit?.code ?? null,
      };
    }
    const reviewNote =
      verdict == null
        ? "المطابقة الذكية غير متاحة الآن — أُرسل البند للمراجعة بدل إنشاء صنف جديد"
        : `مرشح غير مؤكد: ${verdict.reason || "بدون سبب"}`;
    const created = await createPending(
      input,
      normalized,
      null,
      shortlistPreview(candidates),
      "model-review",
    );
    await db
      .update(itemMasterTable)
      .set({ reviewNote, reviewRecommendation: "review" })
      .where(eq(itemMasterTable.id, created.itemMasterId));
    return {
      itemMasterId: created.itemMasterId,
      status: "pending",
      proposedUnspscCode: null,
      shortlist: [],
      matchedBy: "model-review",
      code: null,
    };
  }

  // A pending proposal for the same item already exists: return it, do not
  // create a second row (the unique normalised key would refuse anyway).
  const shortlist = await searchUnspsc(input.description ?? input.partNo ?? "", {
    brand: input.brand,
  });
  const top = shortlist[0];
  let chosen: ShortlistEntry | null = null;
  let matchedBy: Proposal["matchedBy"] = "search";
  if (top && top.score >= SCORE_WIN && (!shortlist[1] || top.score >= shortlist[1].score + 2)) {
    chosen = top;
  } else if (shortlist.filter((c) => c.score >= SCORE_PLAUSIBLE).length >= 2) {
    // Ambiguous: exactly the case for the model, constrained to the shortlist.
    const picked = await pickFromShortlist(input.description ?? "", shortlist);
    if (picked) {
      chosen = picked;
      matchedBy = "model";
    }
  }

  const created = await createPending(input, normalized, chosen, shortlist, matchedBy);
  return {
    itemMasterId: created.itemMasterId,
    status: "pending",
    proposedUnspscCode: chosen?.code ?? null,
    shortlist,
    matchedBy,
    code: null,
  };
}

async function findByAlias(partNo: string) {
  const [row] = await db
    .select({
      itemMasterId: itemMasterTable.id,
      code: itemMasterTable.code,
      status: itemMasterTable.status,
      proposedUnspscCode: itemMasterTable.proposedUnspscCode,
    })
    .from(itemMasterAliasTable)
    .innerJoin(itemMasterTable, eq(itemMasterTable.id, itemMasterAliasTable.itemMasterId))
    .where(and(eq(itemMasterAliasTable.kind, "part_no"), eq(itemMasterAliasTable.value, partNo)))
    .limit(1);
  return row ?? null;
}

async function findByDescription(normalized: string | null) {
  if (!normalized) return null;
  const [row] = await db
    .select({
      itemMasterId: itemMasterTable.id,
      code: itemMasterTable.code,
      status: itemMasterTable.status,
      proposedUnspscCode: itemMasterTable.proposedUnspscCode,
    })
    .from(itemMasterTable)
    .where(eq(itemMasterTable.normalizedDescription, normalized))
    .limit(1);
  return row ?? null;
}

// ── Catalogue match (the picker's own search, at entry) ──────────────────────
export interface CatalogHit {
  itemMasterId: number;
  code: string;
  matchedBy: "part_no" | "description" | "text";
}

/**
 * Find the ACTIVE, CODED item master row this line is — by part number, by exact
 * normalised description, then by the same keyword search the item-code picker
 * runs. Only rows that already carry a code are candidates: linking to a row
 * with no code would put the line in the same blank state it is in now.
 *
 * The keyword pass is deliberately conservative: a candidate must CONTAIN the
 * line's text (or be contained by it) at 60% or more of its length, and exactly
 * one candidate may qualify. Two plausible items mean a human decides, which is
 * the picker's job and stays so.
 */
export async function matchActiveCatalog(
  description: string | null | undefined,
  partNo: string | null | undefined,
): Promise<CatalogHit | null> {
  const pn = normalizePartNumber(partNo);
  if (pn && !PART_NUMBER_PLACEHOLDERS.has(pn)) {
    const [byPart] = await db
      .select({ id: itemMasterTable.id, code: itemMasterTable.code })
      .from(itemMasterTable)
      .where(
        and(
          eq(itemMasterTable.status, "active"),
          isNotNull(itemMasterTable.code),
          eq(itemMasterTable.partNo, pn),
        ),
      )
      .limit(1);
    if (byPart?.code) return { itemMasterId: byPart.id, code: byPart.code, matchedBy: "part_no" };
    // A part number already known under another item's alias is the same item.
    const alias = await findByAlias(pn);
    if (alias && alias.status === "active" && alias.code) {
      return { itemMasterId: alias.itemMasterId, code: alias.code, matchedBy: "part_no" };
    }
  }

  const normalized = normalizeItemDescription(description);
  if (!normalized) return null;

  const [exact] = await db
    .select({ id: itemMasterTable.id, code: itemMasterTable.code })
    .from(itemMasterTable)
    .where(
      and(
        eq(itemMasterTable.status, "active"),
        isNotNull(itemMasterTable.code),
        eq(itemMasterTable.normalizedDescription, normalized),
      ),
    )
    .limit(1);
  if (exact?.code) return { itemMasterId: exact.id, code: exact.code, matchedBy: "description" };

  const terms = searchTerms(description ?? "", null);
  if (terms.length === 0) return null;
  const patterns = terms.slice(0, 6).map((t) => `%${t}%`);
  const rows = await db
    .select({
      id: itemMasterTable.id,
      code: itemMasterTable.code,
      displayDescription: itemMasterTable.displayDescription,
    })
    .from(itemMasterTable)
    .where(
      and(
        eq(itemMasterTable.status, "active"),
        isNotNull(itemMasterTable.code),
        or(...patterns.map((p) => ilike(itemMasterTable.displayDescription, p))),
      ),
    )
    .limit(60);

  // Compare the way a person reads them: the line's own words against the
  // row's DISPLAY description. Comparing identity signatures instead (ds:… /
  // pn:…) silently failed whenever the two sides had been normalised by
  // different versions or from different inputs — the item was right there and
  // the match still missed it.
  const line = normalizeText(description ?? "").toLowerCase();
  if (line.length < 8) return null;
  const hits = rows.filter((r) => {
    const text = normalizeText(r.displayDescription ?? "").toLowerCase();
    if (!text || !r.code) return false;
    const [longer, shorter] = text.length >= line.length ? [text, line] : [line, text];
    return shorter.length >= 8 && longer.includes(shorter) && shorter.length / longer.length >= 0.6;
  });
  if (hits.length === 1) {
    return { itemMasterId: hits[0].id, code: hits[0].code as string, matchedBy: "text" };
  }
  return null;
}

/** Existing item master rows that could be the same item, by keyword. */
async function findItemCandidates(query: string, limit: number): Promise<MatchCandidate[]> {
  const words = normalizeText(query)
    .split(" ")
    .filter((w) => w.length >= 4)
    .slice(0, 4);
  if (!words.length) return [];
  try {
    const rows = await db
      .select({
        id: itemMasterTable.id,
        code: itemMasterTable.code,
        partNo: itemMasterTable.partNo,
        description: itemMasterTable.displayDescription,
      })
      .from(itemMasterTable)
      .where(
        and(
          eq(itemMasterTable.status, "active"),
          or(...words.map((w) => ilike(itemMasterTable.displayDescription, `%${w}%`))),
        ),
      )
      .limit(limit);
    return rows.map((r) => ({
      id: r.id,
      code: r.code,
      partNo: r.partNo,
      description: (r.description ?? "").slice(0, 200),
    }));
  } catch (err) {
    logger.warn({ err }, "item-master: candidate lookup failed");
    return [];
  }
}

/** The candidates as a shortlist shape, so a reviewer sees what the model saw. */
function shortlistPreview(candidates: MatchCandidate[]): ShortlistEntry[] {
  return candidates.slice(0, 8).map((c) => ({
    code: c.code ?? "",
    title: c.description.slice(0, 120),
    score: 0,
  })) as ShortlistEntry[];
}

async function createPending(
  input: ItemMasterInput,
  normalized: string | null,
  chosen: ShortlistEntry | null,
  shortlist: ShortlistEntry[],
  matchedBy: Proposal["matchedBy"],
): Promise<{ itemMasterId: number }> {
  const display = (input.description ?? input.partNo ?? "").trim().slice(0, 500);
  // The part number is the identity when it is a real one. `part_no` carries it
  // normalised so the partial unique index can enforce one row per part number;
  // placeholders stay NULL so they never collide.
  const rawPartNo = normalizePartNumber(input.partNo);
  const identityPartNo = rawPartNo && !PART_NUMBER_PLACEHOLDERS.has(rawPartNo) ? rawPartNo : null;
  const [row] = await db
    .insert(itemMasterTable)
    .values({
      // No code yet: a code exists only after review.
      code: null,
      partNo: identityPartNo,
      unspscCode: null,
      proposedUnspscCode: chosen?.code ?? null,
      normalizedDescription: normalized ?? `pn:${normalizePartNumber(input.partNo) ?? display}`,
      displayDescription: display,
      categoryId: input.categoryId ?? null,
      uom: input.uom ?? null,
      status: "pending",
      matchSource: matchedBy,
      matchScore: chosen ? String(chosen.score) : null,
      shortlist: shortlist.length ? JSON.stringify(shortlist) : null,
      sourceLine: (input.description ?? "").slice(0, 1000) || null,
      occurrences: 1,
    })
    // One row per normalised item. The row this statement inserts is ALWAYS
    // `pending` (a code only exists after review), so the identity that can
    // actually collide here is the normalised description — the unique index
    // that exists for every status — not the part-number index, whose predicate
    // only covers ACTIVE rows and therefore can never arbitrate this insert.
    // Naming a target no index can satisfy made Postgres reject the whole
    // statement with «no unique or exclusion constraint matching the ON CONFLICT
    // specification», which is how every new line lost its code.
    .onConflictDoUpdate({
      target: itemMasterTable.normalizedDescription,
      set: {
        occurrences: sql`${itemMasterTable.occurrences} + 1`,
        lastSeenAt: new Date(),
      },
    })
    .returning({ id: itemMasterTable.id });

  const partNo = normalizePartNumber(input.partNo);
  if (partNo) await rememberAlias(row.id, "part_no", partNo, input.partNo);
  return { itemMasterId: row.id };
}

async function rememberAlias(
  itemMasterId: number,
  kind: "description" | "part_no" | "supplier_part",
  value: string,
  raw: string | null | undefined,
): Promise<void> {
  try {
    await db
      .insert(itemMasterAliasTable)
      .values({ itemMasterId, kind, value, rawValue: (raw ?? "").slice(0, 500), hits: 1 })
      .onConflictDoUpdate({
        target: [itemMasterAliasTable.kind, itemMasterAliasTable.value],
        set: { hits: sql`${itemMasterAliasTable.hits} + 1` },
      });
  } catch (err) {
    logger.warn({ err, kind }, "item-master: alias write failed (non-fatal)");
  }
}

async function touchMaster(itemMasterId: number, input: ItemMasterInput): Promise<void> {
  await db
    .update(itemMasterTable)
    .set({
      occurrences: sql`${itemMasterTable.occurrences} + 1`,
      lastSeenAt: new Date(),
      ...(input.categoryId != null ? { categoryId: input.categoryId } : {}),
      ...(input.uom ? { uom: input.uom } : {}),
    })
    .where(eq(itemMasterTable.id, itemMasterId));
}

/** The model, constrained to the shortlist it was given. */
async function pickFromShortlist(
  raw: string,
  shortlist: ShortlistEntry[],
): Promise<ShortlistEntry | null> {
  try {
    const { chatCompletion } = await import("../ai-assistant/llm");
    const listing = shortlist.map((c, i) => `${i + 1}. ${c.code} — ${c.title}`).join("\n");
    const res = await chatCompletion({
      model: process.env.ITEM_MASTER_MATCH_MODEL || "",
      messages: [
        {
          role: "system",
          content:
            'أنت مطابق بنود UNSPSC. اختر رقمًا واحدًا فقط من القائمة، أو 0 إذا لم يناسب أي منها. أعد JSON فقط: {"pick":0}',
        },
        { role: "user", content: `البند: ${raw}\n\nالقائمة:\n${listing}` },
      ],
      temperature: 0,
      maxTokens: 60,
      toolChoice: "none",
    });
    const m = /"pick"\s*:\s*(\d+)/.exec(res.content ?? "");
    const pick = m ? Number(m[1]) : 0;
    if (!pick || pick < 1 || pick > shortlist.length) return null;
    return shortlist[pick - 1];
  } catch (err) {
    logger.warn({ err }, "item-master: model pick failed — leaving the proposal for review");
    return null;
  }
}

// ── Approval (the only place a code is created) ──────────────────────────────
/**
 * Approve a pending item: validate the UNSPSC code against the reference table,
 * allocate the next suffix for that code, and write the full code. Idempotent:
 * an already-active item is returned untouched.
 */
export async function approveItemMaster(
  itemMasterId: number,
  opts: { unspscCode: string; approvedBy?: number | null },
): Promise<{ code: string } | null> {
  const [master] = await db
    .select({ id: itemMasterTable.id, status: itemMasterTable.status, code: itemMasterTable.code })
    .from(itemMasterTable)
    .where(eq(itemMasterTable.id, itemMasterId));
  if (!master) return null;
  if (master.status === "active" && master.code) return { code: master.code };

  const unspsc = opts.unspscCode.trim();
  const [ref] = await db
    .select({ code: unspscCodeTable.code })
    .from(unspscCodeTable)
    .where(eq(unspscCodeTable.code, unspsc));
  // Never store a code that is not in the codeset.
  if (!ref) throw new Error(`UNSPSC code ${unspsc} is not in the codeset`);

  // Atomic per-code suffix allocation.
  const [seqRow] = await db
    .insert(unspscCodeSeqTable)
    .values({ unspscCode: unspsc, lastSeq: ITEM_CODE_FORMAT.startAt })
    .onConflictDoUpdate({
      target: unspscCodeSeqTable.unspscCode,
      set: { lastSeq: sql`${unspscCodeSeqTable.lastSeq} + 1` },
    })
    .returning({ lastSeq: unspscCodeSeqTable.lastSeq });

  const code = formatItemCode(unspsc, Number(seqRow.lastSeq));
  await db
    .update(itemMasterTable)
    .set({
      code,
      unspscCode: unspsc,
      proposedUnspscCode: unspsc,
      status: "active",
      approvedBy: opts.approvedBy ?? null,
      approvedAt: new Date(),
    })
    .where(eq(itemMasterTable.id, itemMasterId));
  return { code };
}

/**
 * Re-code an ALREADY ACTIVE item onto a different UNSPSC commodity.
 *
 * `approveItemMaster` is deliberately idempotent on an active row: it returns the
 * existing code untouched, because approval must never re-allocate a code by
 * accident. That left the catalogue with no way to correct a wrong commodity —
 * the only exit the UI had was «create a new item», which produced a SECOND item
 * for the same description and left the older requests on the old code.
 *
 * This is the explicit, operator-driven correction: it allocates the next suffix
 * for the NEW commodity and rewrites the item's code in place, so every line
 * linked to the item follows at once. The previous code is returned so the caller
 * can audit «52161512.0026 → 52161533.0001». Codes are never reused: the sequence
 * for the new commodity only moves forward.
 */
export async function recodeItemMaster(
  itemMasterId: number,
  opts: { unspscCode: string; approvedBy?: number | null },
): Promise<{ code: string; previousCode: string | null } | null> {
  const [master] = await db
    .select({
      id: itemMasterTable.id,
      status: itemMasterTable.status,
      code: itemMasterTable.code,
      unspscCode: itemMasterTable.unspscCode,
    })
    .from(itemMasterTable)
    .where(eq(itemMasterTable.id, itemMasterId));
  if (!master) return null;
  if (master.status !== "active" || !master.code) return null;

  const unspsc = opts.unspscCode.trim();
  const [ref] = await db
    .select({ code: unspscCodeTable.code })
    .from(unspscCodeTable)
    .where(eq(unspscCodeTable.code, unspsc));
  // Never store a code that is not in the codeset.
  if (!ref) throw new Error(`UNSPSC code ${unspsc} is not in the codeset`);

  // Same commodity: the item already carries the right classification.
  if (master.unspscCode === unspsc) {
    return { code: master.code, previousCode: master.code };
  }

  const [seqRow] = await db
    .insert(unspscCodeSeqTable)
    .values({ unspscCode: unspsc, lastSeq: ITEM_CODE_FORMAT.startAt })
    .onConflictDoUpdate({
      target: unspscCodeSeqTable.unspscCode,
      set: { lastSeq: sql`${unspscCodeSeqTable.lastSeq} + 1` },
    })
    .returning({ lastSeq: unspscCodeSeqTable.lastSeq });

  const code = formatItemCode(unspsc, Number(seqRow.lastSeq));
  await db
    .update(itemMasterTable)
    .set({ code, unspscCode: unspsc, proposedUnspscCode: unspsc })
    .where(eq(itemMasterTable.id, itemMasterId));
  return { code, previousCode: master.code };
}

/** The review queue: everything waiting for a human, newest first. */
export async function listPendingItems(limit = 100) {
  return db
    .select({
      id: itemMasterTable.id,
      displayDescription: itemMasterTable.displayDescription,
      proposedUnspscCode: itemMasterTable.proposedUnspscCode,
      shortlist: itemMasterTable.shortlist,
      matchSource: itemMasterTable.matchSource,
      matchScore: itemMasterTable.matchScore,
      sourceLine: itemMasterTable.sourceLine,
      occurrences: itemMasterTable.occurrences,
      firstSeenAt: itemMasterTable.firstSeenAt,
    })
    .from(itemMasterTable)
    .where(eq(itemMasterTable.status, "pending"))
    .orderBy(itemMasterTable.firstSeenAt)
    .limit(limit);
}

// ── Worker review (read-only for the worker) ─────────────────────────────────
/**
 * The batch the worker reviews: pending items with the line text, the proposed
 * code, the shortlist and the scores. Read-only — nothing here writes.
 */
export async function listPendingForWorker(limit = 25) {
  return db
    .select({
      itemMasterId: itemMasterTable.id,
      lineText: itemMasterTable.sourceLine,
      displayDescription: itemMasterTable.displayDescription,
      proposedUnspscCode: itemMasterTable.proposedUnspscCode,
      shortlist: itemMasterTable.shortlist,
      matchSource: itemMasterTable.matchSource,
      matchScore: itemMasterTable.matchScore,
      occurrences: itemMasterTable.occurrences,
    })
    .from(itemMasterTable)
    .where(eq(itemMasterTable.status, "pending"))
    .orderBy(itemMasterTable.firstSeenAt)
    .limit(Math.min(Math.max(limit, 1), 100));
}

/**
 * Store the worker's recommendation on a pending row. This writes a NOTE only:
 * it never sets `code`, `unspsc_code` or `status`, so the worker stays read-only
 * on the data that matters and approval stays a human click.
 */
export async function recordWorkerReview(
  itemMasterId: number,
  review: {
    action: "approve" | "pick" | "duplicate";
    unspscCode?: string | null;
    note?: string | null;
  },
): Promise<boolean> {
  const action = review.action;
  if (action !== "approve" && action !== "pick" && action !== "duplicate") return false;
  let code: string | null = null;
  if (action === "pick" || action === "approve") {
    const candidate = (review.unspscCode ?? "").trim();
    if (candidate) {
      const [ref] = await db
        .select({ code: unspscCodeTable.code })
        .from(unspscCodeTable)
        .where(eq(unspscCodeTable.code, candidate));
      if (!ref) return false; // never accept a code outside the codeset
      code = candidate;
    }
  }
  const [row] = await db
    .update(itemMasterTable)
    .set({
      reviewRecommendation: action,
      reviewUnspscCode: code,
      reviewNote: (review.note ?? "").slice(0, 2000) || null,
      reviewedByWorkerAt: new Date(),
    })
    .where(and(eq(itemMasterTable.id, itemMasterId), eq(itemMasterTable.status, "pending")))
    .returning({ id: itemMasterTable.id });
  return Boolean(row);
}

/**
 * "Accept all reviewed": approve every pending item the worker recommended,
 * each with its own code. Human-triggered from the portal; one click, many rows.
 */
export async function approveAllReviewed(
  opts: { approvedBy?: number | null; itemMasterIds?: number[] } = {},
): Promise<{ approved: number; codes: string[] }> {
  const rows = await db
    .select({
      id: itemMasterTable.id,
      recommended: itemMasterTable.reviewRecommendation,
      reviewCode: itemMasterTable.reviewUnspscCode,
      proposed: itemMasterTable.proposedUnspscCode,
    })
    .from(itemMasterTable)
    .where(eq(itemMasterTable.status, "pending"));

  const codes: string[] = [];
  for (const row of rows) {
    if (opts.itemMasterIds && !opts.itemMasterIds.includes(row.id)) continue;
    if (row.recommended !== "approve" && row.recommended !== "pick") continue;
    const target = row.reviewCode ?? row.proposed;
    if (!target) continue;
    const res = await approveItemMaster(row.id, {
      unspscCode: target,
      approvedBy: opts.approvedBy ?? null,
    });
    if (res) codes.push(res.code);
  }
  return { approved: codes.length, codes };
}

// ── The hook classification already runs at ──────────────────────────────────
/**
 * Attach every line of one customer RFQ to its master row (creating a pending
 * proposal when the item is new). No code is written here.
 */
export async function ensureItemMasterForRfq(
  customerRfqId: number,
  opts: { newItemIds?: number[] } = {},
): Promise<Proposal[]> {
  const items = await db
    .select({
      id: customerRfqItemsTable.id,
      description: customerRfqItemsTable.description,
      partNo: customerRfqItemsTable.partNo,
      lineItem: customerRfqItemsTable.lineItem,
      uom: customerRfqItemsTable.uom,
      categoryId: customerRfqItemsTable.categoryId,
    })
    .from(customerRfqItemsTable)
    .where(eq(customerRfqItemsTable.customerRfqId, customerRfqId))
    .orderBy(customerRfqItemsTable.id);

  const target =
    opts.newItemIds && opts.newItemIds.length > 0
      ? items.filter((i) => opts.newItemIds!.includes(i.id))
      : items;

  const out: Proposal[] = [];
  for (const it of target) {
    // Per line: one bad line must never cost the rest of the request its code.
    // A failure here is logged at ERROR (it used to be one silent warn for the
    // whole RFQ) and the line is left unlinked, which the line itself now shows.
    try {
      const p = await resolveItemMaster({
        customerRfqItemId: it.id,
        description: it.description,
        partNo: it.partNo,
        lineItem: it.lineItem,
        uom: it.uom,
        categoryId: it.categoryId,
      });
      if (!p) continue;
      await db
        .update(customerRfqItemsTable)
        .set({ itemMasterId: p.itemMasterId })
        .where(eq(customerRfqItemsTable.id, it.id));
      out.push(p);
    } catch (err) {
      logger.error(
        { err, customerRfqId, customerRfqItemId: it.id, partNo: it.partNo },
        "item-master: attach failed for ONE line — the line stays uncoded",
      );
    }
  }
  return out;
}

/** Best-effort wrapper for the save paths — never fails the RFQ. */
export async function ensureItemMasterForRfqSafe(
  customerRfqId: number,
  opts: { newItemIds?: number[] } = {},
): Promise<void> {
  try {
    await ensureItemMasterForRfq(customerRfqId, opts);
  } catch (err) {
    logger.error({ err, customerRfqId }, "item-master: attach pass failed");
  }
}

/**
 * The backlog: every non-cancelled line with no item master row that ALREADY
 * matches an active, coded item in the catalogue. Nothing is created here — no
 * item row, no proposal, no code — so the sweep can never invent an identity; a
 * line with no catalogue match stays unlinked and shows «يحتاج كود».
 *
 * Idempotent (it only writes a link where none exists) and bounded, so it is
 * safe on every boot. It exists because the insert bug above left a backlog:
 * those lines were never tried, not rejected.
 */
export async function backfillItemCodes(limit = 500): Promise<{ scanned: number; linked: number }> {
  const rows = await db
    .select({
      id: customerRfqItemsTable.id,
      description: customerRfqItemsTable.description,
      partNo: customerRfqItemsTable.partNo,
    })
    .from(customerRfqItemsTable)
    .where(
      and(isNull(customerRfqItemsTable.itemMasterId), eq(customerRfqItemsTable.isCancelled, false)),
    )
    .orderBy(desc(customerRfqItemsTable.id))
    .limit(Math.min(Math.max(limit, 1), 2000));

  let linked = 0;
  for (const it of rows) {
    try {
      const hit = await matchActiveCatalog(it.description, it.partNo);
      if (!hit) continue;
      await db
        .update(customerRfqItemsTable)
        .set({ itemMasterId: hit.itemMasterId })
        .where(eq(customerRfqItemsTable.id, it.id));
      linked += 1;
    } catch (err) {
      logger.warn({ err, customerRfqItemId: it.id }, "item-master: backfill line failed");
    }
  }
  return { scanned: rows.length, linked };
}
