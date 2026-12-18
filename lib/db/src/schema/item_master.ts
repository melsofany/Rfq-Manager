import {
  pgTable,
  text,
  serial,
  timestamp,
  integer,
  numeric,
  uniqueIndex,
  index,
} from "drizzle-orm/pg-core";

// ── UNSPSC reference data — بيانات مرجعية للقراءة فقط ───────────────────────
// Loaded from the official UNGM export (https://www.ungm.org/Public/UNSPSC/Excel).
// Nothing writes here at runtime; an item's code must exist in this table.
export const unspscCodeTable = pgTable(
  "unspsc_code",
  {
    // The 8-digit commodity code (segment 10xxxxxx → family → class → commodity).
    code: text("code").primaryKey(),
    segmentCode: text("segment_code"),
    segmentTitle: text("segment_title"),
    familyCode: text("family_code"),
    familyTitle: text("family_title"),
    classCode: text("class_code"),
    classTitle: text("class_title"),
    // The commodity title — what the matcher searches and what a reviewer reads.
    title: text("title").notNull(),
    // Definition, when the published codeset carries one (UNGM's export does not).
    definition: text("definition"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    titleIdx: index("unspsc_code_title_idx").on(t.title),
    segmentIdx: index("unspsc_code_segment_idx").on(t.segmentCode),
  }),
);

// ── Per-UNSPSC suffix counter — العدّاد لكل كود ──────────────────────────────
// The item code is `<unspsc>.<4-digit>` and the suffix is per UNSPSC code, so a
// commodity keeps a tidy block (44103103.0001, .0002 …). Allocation is a single
// atomic upsert, so two concurrent saves cannot take the same suffix.
export const unspscCodeSeqTable = pgTable("unspsc_code_seq", {
  unspscCode: text("unspsc_code").primaryKey(),
  lastSeq: integer("last_seq").notNull().default(0),
});

// ── Item master — السجل الموحّد للبنود ───────────────────────────────────────
// One row per real item. The row exists BEFORE it has a code: a new match lands
// as `pending` with its proposal, shortlist and source text, and only a
// reviewer's approval promotes it to `active` and allocates the suffix.
//
// Uniqueness is enforced here, in the database, not only in code:
//  • item_master_code_key — one full code per row, never shared.
//  • item_master_normalized_key — one row per normalised item, so the same item
//    can never end up with two different codes.
export const itemMasterTable = pgTable(
  "item_master",
  {
    id: serial("id").primaryKey(),
    // NULL until approved. `<unspsc>.<suffix>`, e.g. 44103103.0001.
    code: text("code"),
    // The normalised part number — the item's identity when it has a real one.
    // A partial unique index (status='active', non-placeholder) keeps one row
    // per part number, so a description difference can never split an item.
    partNo: text("part_no"),
    // The description translated once and reused by every surface. The original
    // `displayDescription` is never altered; this sits beside it as a second line.
    descriptionTranslation: text("description_translation"),
    descriptionTranslationLang: text("description_translation_lang"),
    // The UNSPSC commodity code: the item's classification. Must exist in
    // unspsc_code. `proposed_unspsc_code` is the machine's suggestion before a
    // reviewer confirms it.
    unspscCode: text("unspsc_code"),
    proposedUnspscCode: text("proposed_unspsc_code"),
    // Matching key: description folded by the classifier's own normaliser.
    normalizedDescription: text("normalized_description").notNull(),
    displayDescription: text("display_description").notNull(),
    categoryId: integer("category_id"),
    uom: text("uom"),
    // 'pending' (awaiting review) | 'active' | 'retired'. A retired row keeps its
    // code forever; codes are never reused.
    status: text("status").notNull().default("pending"),
    // How the proposal was reached and how sure the search was.
    matchSource: text("match_source"),
    matchScore: numeric("match_score", { precision: 6, scale: 3 }),
    // The shortlist the choice came from, JSON: [{code,title,score}]. Stored so
    // a reviewer (and an auditor later) sees exactly what the machine saw.
    shortlist: text("shortlist"),
    // The line text the proposal came from.
    sourceLine: text("source_line"),
    // The worker's read-only review of this proposal: 'approve' | 'pick' |
    // 'duplicate'. A recommendation only — it never sets a code or a status.
    reviewRecommendation: text("review_recommendation"),
    reviewUnspscCode: text("review_unspsc_code"),
    reviewNote: text("review_note"),
    reviewedByWorkerAt: timestamp("reviewed_by_worker_at", { withTimezone: true }),
    approvedBy: integer("approved_by"),
    approvedAt: timestamp("approved_at", { withTimezone: true }),
    firstSeenAt: timestamp("first_seen_at", { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
    occurrences: integer("occurrences").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => ({
    codeUnique: uniqueIndex("item_master_code_key").on(t.code),
    normalizedUnique: uniqueIndex("item_master_normalized_key").on(t.normalizedDescription),
    unspscIdx: index("item_master_unspsc_idx").on(t.unspscCode),
    statusIdx: index("item_master_status_idx").on(t.status),
  }),
);

// ── Aliases — كل صيغة أخرى تُطابق نفس البند ─────────────────────────────────
// kind: 'description' | 'part_no' | 'supplier_part'. One value can only ever
// point at one item, which is what stops a typo creating a second row.
export const itemMasterAliasTable = pgTable(
  "item_master_alias",
  {
    id: serial("id").primaryKey(),
    itemMasterId: integer("item_master_id")
      .notNull()
      .references(() => itemMasterTable.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    value: text("value").notNull(),
    rawValue: text("raw_value"),
    hits: integer("hits").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    kindValueUnique: uniqueIndex("item_master_alias_kind_value_key").on(t.kind, t.value),
    masterIdx: index("item_master_alias_master_idx").on(t.itemMasterId),
  }),
);
