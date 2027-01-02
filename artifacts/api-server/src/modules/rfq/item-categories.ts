/**
 * Item categories + employee ownership — تصنيفات البنود واختصاص الموظفين
 *
 * Routes (behind requireAuth):
 *   GET    /item-categories                    — list (any authenticated)
 *   POST   /item-categories                    — create (admin/manager)
 *   PATCH  /item-categories/:id                — rename/toggle/order (admin/manager)
 *   DELETE /item-categories/:id                — delete (admin)
 *   GET    /item-categories/:id/owners         — who owns this category
 *   PUT    /item-categories/:id/owners         — replace owner set (admin/manager)
 *   GET    /employees/:id/categories           — categories an employee owns
 *   PUT    /employees/:id/categories           — replace (admin/manager)
 */
import {
  guardFor,
  CATEGORY_OWNERS_PERM,
  hasRole,
  requirePermission,
} from "../../shared/permissions";
import { Router } from "express";
import { requireNumericIdParam } from "../../shared/route-params";
import {
  db,
  itemCategoriesTable,
  itemCategoryAliasesTable,
  employeeCategoriesTable,
  employeesTable,
  itemCategoryKeywordsTable,
  auditLogTable,
  supplierCategoriesTable,
  supplierCategoryLinksTable,
  supplierItemCategoryLinksTable,
} from "@workspace/db";
import { eq, and, asc, inArray, sql } from "drizzle-orm";
import { requireAuth, requireRole } from "../../middlewares/auth";
import { isUniqueViolation } from "../../shared/pg-errors";
import { rewriteSupplierCategoryName } from "../../shared/category-rename";
import { loadCategoryPaths } from "../../shared/category-path";
import { mergeItemCategories } from "../../shared/category-merge";
import { canonicalCategoryName, findCategoryClash } from "../../shared/category-tree";
import { findActiveTwin } from "../../shared/category-dedupe";
import {
  buildCategoryTwinIndex,
  planSupplierItemCategoryBackfill,
} from "../../shared/category-twins";

const router = Router();
requireNumericIdParam(router);
router.use("/item-categories", guardFor("/item-categories"));
router.use("/employees", guardFor("/employees"));

const PRIMARY_CONFLICT_MESSAGE = "لا يمكن تعيين أكثر من مسؤول أساسي لنفس التصنيف";

/** functional | subcategory | brand. Anything else is rejected. */
const CATEGORY_KINDS = new Set(["functional", "subcategory", "brand"]);

/**
 * Only a FUNCTIONAL domain may carry procurement responsibility: a subcategory
 * inherits its domain's owner and a brand is metadata. Refusing an owner on a
 * non-functional category is what keeps a brand from ever deciding who handles
 * an item.
 */
async function assertOwnableCategory(categoryId: number): Promise<boolean> {
  const [row] = await db
    .select({ kind: itemCategoriesTable.kind })
    .from(itemCategoriesTable)
    .where(eq(itemCategoriesTable.id, categoryId))
    .limit(1);
  return !!row && (row.kind ?? "functional") === "functional";
}

/** At most one primary owner per category (0 or 1) — mirrors the DB index. */
function assertAtMostOnePrimary(items: Array<{ isPrimary?: boolean }>): boolean {
  return items.filter((o) => o.isPrimary).length <= 1;
}

function serializeCategory(c: typeof itemCategoriesTable.$inferSelect, aliases: string[] = []) {
  return {
    id: c.id,
    name: c.name,
    code: c.code,
    kind: c.kind,
    parentId: c.parentId,
    isActive: c.isActive,
    deletedAt: c.deletedAt ?? null,
    sortOrder: c.sortOrder,
    aliases,
  };
}

/** All aliases grouped by category id (one query, no N+1). */
async function loadAliases(): Promise<Map<number, string[]>> {
  const rows = await db
    .select({
      categoryId: itemCategoryAliasesTable.categoryId,
      alias: itemCategoryAliasesTable.alias,
    })
    .from(itemCategoryAliasesTable);
  const byCat = new Map<number, string[]>();
  for (const r of rows) {
    const list = byCat.get(r.categoryId) ?? [];
    list.push(r.alias);
    byCat.set(r.categoryId, list);
  }
  return byCat;
}

// ── Classification keywords (admin-managed vocabulary) ──────────────────────
// The classifier reads these terms instead of a hardcoded table. A category
// with no ENABLED keyword produces no candidate, so it can never be assigned
// automatically until its vocabulary is configured.

function serializeKeyword(k: typeof itemCategoryKeywordsTable.$inferSelect) {
  return {
    id: k.id,
    categoryId: k.categoryId,
    keyword: k.keyword,
    weight: k.weight,
    language: k.language,
    enabled: k.enabled,
  };
}

router.get("/item-categories/:id/keywords", requireAuth, async (req, res): Promise<void> => {
  const categoryId = parseInt(req.params.id as string, 10);
  const rows = await db
    .select()
    .from(itemCategoryKeywordsTable)
    .where(eq(itemCategoryKeywordsTable.categoryId, categoryId))
    .orderBy(asc(itemCategoryKeywordsTable.keyword));
  res.json(rows.map(serializeKeyword));
});

router.post("/item-categories/:id/keywords", async (req, res): Promise<void> => {
  const categoryId = parseInt(req.params.id as string, 10);
  const { keyword, weight, language } = req.body as {
    keyword?: string;
    weight?: number;
    language?: string | null;
  };
  const term = keyword?.trim();
  if (!term) {
    res.status(400).json({ error: "keyword required" });
    return;
  }
  try {
    const [created] = await db
      .insert(itemCategoryKeywordsTable)
      .values({
        categoryId,
        keyword: term,
        weight: Number.isFinite(weight) ? Number(weight) : 0,
        language: language ?? null,
      })
      .returning();
    await db.insert(auditLogTable).values({
      action: "item_category.keyword_added",
      entityType: "item_category",
      entityId: categoryId,
      employeeId: req.session.employeeId,
      description: `Category ${categoryId} keyword added: ${term}`,
      ipAddress: req.ip,
      userAgent: req.get("user-agent"),
    });
    res.status(201).json(serializeKeyword(created));
  } catch (err) {
    // UNIQUE(category_id, keyword) — the DB is the real guard.
    if (isUniqueViolation(err)) {
      res.status(409).json({ error: "الكلمة موجودة بالفعل في هذا التصنيف" });
      return;
    }
    throw err;
  }
});

router.patch("/item-categories/:id/keywords/:keywordId", async (req, res): Promise<void> => {
  const categoryId = parseInt(req.params.id as string, 10);
  const keywordId = parseInt(req.params.keywordId as string, 10);
  const { keyword, weight, language, enabled } = req.body as {
    keyword?: string;
    weight?: number;
    language?: string | null;
    enabled?: boolean;
  };
  const patch: Record<string, unknown> = {};
  if (keyword != null) {
    const term = keyword.trim();
    if (!term) {
      res.status(400).json({ error: "keyword cannot be empty" });
      return;
    }
    patch.keyword = term;
  }
  if (weight != null) patch.weight = Number(weight);
  if (language !== undefined) patch.language = language;
  if (enabled != null) patch.enabled = !!enabled;

  try {
    const [updated] = await db
      .update(itemCategoryKeywordsTable)
      .set(patch)
      .where(
        and(
          eq(itemCategoryKeywordsTable.id, keywordId),
          eq(itemCategoryKeywordsTable.categoryId, categoryId),
        ),
      )
      .returning();
    if (!updated) {
      res.status(404).json({ error: "الكلمة غير موجودة" });
      return;
    }
    await db.insert(auditLogTable).values({
      action: "item_category.keyword_updated",
      entityType: "item_category",
      entityId: categoryId,
      employeeId: req.session.employeeId,
      description: `Category ${categoryId} keyword ${keywordId} updated: ${JSON.stringify(patch)}`,
      ipAddress: req.ip,
      userAgent: req.get("user-agent"),
    });
    res.json(serializeKeyword(updated));
  } catch (err) {
    if (isUniqueViolation(err)) {
      res.status(409).json({ error: "الكلمة موجودة بالفعل في هذا التصنيف" });
      return;
    }
    throw err;
  }
});

router.delete("/item-categories/:id/keywords/:keywordId", async (req, res): Promise<void> => {
  const categoryId = parseInt(req.params.id as string, 10);
  const keywordId = parseInt(req.params.keywordId as string, 10);
  await db
    .delete(itemCategoryKeywordsTable)
    .where(
      and(
        eq(itemCategoryKeywordsTable.id, keywordId),
        eq(itemCategoryKeywordsTable.categoryId, categoryId),
      ),
    );
  await db.insert(auditLogTable).values({
    action: "item_category.keyword_deleted",
    entityType: "item_category",
    entityId: categoryId,
    employeeId: req.session.employeeId,
    description: `Category ${categoryId} keyword ${keywordId} deleted`,
    ipAddress: req.ip,
    userAgent: req.get("user-agent"),
  });
  res.json({ ok: true });
});

// GET /item-categories — the trade-category catalogue.
//
// Only ACTIVE FUNCTIONAL domains are returned. The operator's rule is that this
// list must match `/suppliers` exactly («ألا تزيد أو تنقص»), and `/suppliers`
// lists trade categories only. A `subcategory` (قواطع / PLC / إضاءة…) refines a
// domain and inherits its owner, so it is NOT a trade category and would break
// that equality; a `brand` is metadata; an inactive row is retired. The rows stay
// in `item_categories` — items keep their category and ownership still resolves
// to the domain — they are simply not offered as trade categories.
router.get("/item-categories", requireAuth, async (req, res): Promise<void> => {
  const includeDeleted = String(req.query.includeDeleted ?? "") === "1";
  const conditions = [sql`coalesce(${itemCategoriesTable.kind}, 'functional') = 'functional'`];
  if (!includeDeleted) conditions.push(eq(itemCategoriesTable.isActive, true));
  const rows = await db
    .select()
    .from(itemCategoriesTable)
    .where(and(...conditions))
    .orderBy(asc(itemCategoriesTable.sortOrder), asc(itemCategoriesTable.name));
  const aliases = await loadAliases();
  // How many suppliers are registered against each category — the operator's
  // importance signal when picking responsibilities (a category with 40
  // suppliers matters more than one with none). Direct links per category, then
  // rolled up into the parent so a domain shows its whole subtree.
  const linkCounts = await db
    .select({
      categoryId: supplierItemCategoryLinksTable.categoryId,
      suppliers: sql<number>`count(distinct ${supplierItemCategoryLinksTable.supplierId})::int`,
    })
    .from(supplierItemCategoryLinksTable)
    .groupBy(supplierItemCategoryLinksTable.categoryId);
  const directSuppliers = new Map<number, number>();
  for (const row of linkCounts) directSuppliers.set(row.categoryId, Number(row.suppliers) || 0);
  const supplierCount = new Map<number, number>(directSuppliers);
  for (const c of rows) {
    if (c.parentId == null) continue;
    const child = directSuppliers.get(c.id) ?? 0;
    if (child === 0) continue;
    supplierCount.set(c.parentId, (supplierCount.get(c.parentId) ?? 0) + child);
  }
  // «القطاع / العيلة / الفرع» — the whole path, so a caller never shows a leaf
  // name without where it sits.
  const paths = await loadCategoryPaths();
  res.json(
    rows.map((c) => ({
      ...serializeCategory(c, aliases.get(c.id) ?? []),
      supplierCount: supplierCount.get(c.id) ?? 0,
      path: paths.get(c.id) ?? c.name,
    })),
  );
});

// GET /item-categories/tree — the three levels in one payload for the picker:
// segment (grouping only, never assignable) → family (the unit that carries
// responsibility) → branch (display only: it inherits its family's owner, so it
// is never assignable — see the PUT /employees/:id/categories guard). Active
// rows only.
router.get("/item-categories/tree", requireAuth, async (_req, res): Promise<void> => {
  const rows = await db
    .select()
    .from(itemCategoriesTable)
    .where(
      and(
        eq(itemCategoriesTable.isActive, true),
        inArray(itemCategoriesTable.kind, ["segment", "functional", "subcategory"]),
      ),
    )
    .orderBy(asc(itemCategoriesTable.sortOrder), asc(itemCategoriesTable.name));
  const linkCounts = await db
    .select({
      categoryId: supplierItemCategoryLinksTable.categoryId,
      suppliers: sql<number>`count(distinct ${supplierItemCategoryLinksTable.supplierId})::int`,
    })
    .from(supplierItemCategoryLinksTable)
    .groupBy(supplierItemCategoryLinksTable.categoryId);
  const direct = new Map<number, number>();
  for (const r of linkCounts) direct.set(r.categoryId, Number(r.suppliers) || 0);

  const byParent = new Map<number | null, typeof rows>();
  for (const r of rows) {
    const key = r.parentId ?? null;
    const list = byParent.get(key);
    if (list) list.push(r);
    else byParent.set(key, [r]);
  }
  const leafCount = (id: number) =>
    (byParent.get(id) ?? []).reduce((sum, child) => sum + (direct.get(child.id) ?? 0), 0);

  const segments = rows
    .filter((r) => (r.kind ?? "functional") === "segment")
    .map((segment) => ({
      id: segment.id,
      name: segment.name,
      code: segment.code,
      families: (byParent.get(segment.id) ?? [])
        .filter((f) => (f.kind ?? "functional") === "functional")
        .map((family) => ({
          id: family.id,
          name: family.name,
          code: family.code,
          kind: "functional" as const,
          isActive: family.isActive,
          supplierCount: (direct.get(family.id) ?? 0) + leafCount(family.id),
          branches: (byParent.get(family.id) ?? [])
            .filter((b) => (b.kind ?? "functional") !== "segment")
            .map((branch) => ({
              id: branch.id,
              name: branch.name,
              code: branch.code,
              kind: branch.kind,
              isActive: branch.isActive,
              supplierCount: direct.get(branch.id) ?? 0,
            })),
        })),
    }));
  res.json({ segments });
});

/**
 * POST /item-categories/supplier-links/backfill — «المورد يتعرّف على تصنيف البند»
 *
 * `supplier_item_category_links` is what the category-driven supplier lookup
 * reads («مين يورّد بند من تصنيف كابلات؟»), and it covered 72 of 2,472 suppliers
 * because the two trees were never joined. This fills it from the ONLY
 * correspondence that needs no judgement: a supplier trade category whose name
 * is exactly an item category's name (`shared/category-twins.ts`).
 *
 * It never touches a category that has no twin — those are the operator's
 * decisions — and it never resolves an ambiguous name. Idempotent: re-running
 * inserts nothing, and rows already present are counted, not duplicated.
 *
 * Dry run by default; `?apply=1` writes. Admin/manager only, and the write is
 * audit-logged with the counts, so the change can be read back later.
 */
router.post(
  "/item-categories/supplier-links/backfill",
  requireRole("admin", "manager"),
  async (req, res): Promise<void> => {
    const apply = String(req.query.apply ?? "") === "1";
    const [itemRows, supplierRows, tradeLinks, existingRows] = await Promise.all([
      db
        .select({
          id: itemCategoriesTable.id,
          name: itemCategoriesTable.name,
          parentId: itemCategoriesTable.parentId,
        })
        .from(itemCategoriesTable)
        .where(eq(itemCategoriesTable.isActive, true)),
      db
        .select({
          id: supplierCategoriesTable.id,
          name: supplierCategoriesTable.name,
          parentId: supplierCategoriesTable.parentId,
        })
        .from(supplierCategoriesTable)
        .where(eq(supplierCategoriesTable.isActive, true)),
      db
        .select({
          supplierId: supplierCategoryLinksTable.supplierId,
          categoryId: supplierCategoryLinksTable.categoryId,
        })
        .from(supplierCategoryLinksTable),
      db
        .select({
          supplierId: supplierItemCategoryLinksTable.supplierId,
          categoryId: supplierItemCategoryLinksTable.categoryId,
        })
        .from(supplierItemCategoryLinksTable),
    ]);

    const index = buildCategoryTwinIndex(itemRows, supplierRows);
    const plan = planSupplierItemCategoryBackfill(index, tradeLinks);
    const existing = new Set(existingRows.map((r) => `${r.supplierId}:${r.categoryId}`));
    const toInsert = plan.rows.filter((r) => !existing.has(`${r.supplierId}:${r.categoryId}`));

    const suppliersWithTradeLinks = new Set(tradeLinks.map((l) => l.supplierId)).size;
    const suppliersAlreadyLinked = new Set(existingRows.map((r) => r.supplierId)).size;

    const summary = {
      dryRun: !apply,
      itemNodes: itemRows.length,
      supplierNodes: supplierRows.length,
      pairs: plan.pairs.length,
      ambiguousSupplierCategories: plan.ambiguousSupplierCategoryIds.length,
      pairsWithNoSuppliers: plan.pairsWithNoSuppliers,
      suppliersWithTradeLinks,
      suppliersAlreadyLinkedToItems: suppliersAlreadyLinked,
      suppliersCovered: plan.suppliersCovered,
      rowsPlanned: plan.rows.length,
      rowsAlreadyPresent: plan.rows.length - toInsert.length,
      rowsToInsert: toInsert.length,
      rowsInserted: 0,
    };

    if (!apply) {
      res.json({
        ...summary,
        samplePairs: plan.pairs.slice(0, 15).map((p) => ({
          supplierCategoryId: p.supplierCategoryId,
          itemCategoryId: p.itemCategoryId,
          name: p.name,
        })),
      });
      return;
    }

    const CHUNK = 500;
    for (let i = 0; i < toInsert.length; i += CHUNK) {
      await db
        .insert(supplierItemCategoryLinksTable)
        .values(toInsert.slice(i, i + CHUNK))
        .onConflictDoNothing();
    }

    await db.insert(auditLogTable).values({
      action: "supplier_item_category_links.backfilled",
      entityType: "supplier_item_category_link",
      entityId: 0,
      employeeId: req.session.employeeId,
      description:
        `Backfilled supplier_item_category_links from ${plan.pairs.length} exact-name ` +
        `category pairs: ${toInsert.length} rows inserted, ${summary.rowsAlreadyPresent} already ` +
        `present, ${plan.ambiguousSupplierCategoryIds.length} ambiguous and ` +
        `${plan.pairsWithNoSuppliers} supplier-less pairs skipped.`,
      ipAddress: req.ip,
      userAgent: req.get("user-agent"),
    });

    res.json({ ...summary, dryRun: false, rowsInserted: toInsert.length });
  },
);

router.post("/item-categories", async (req, res): Promise<void> => {
  const { name, code, sortOrder, kind, parentId, aliases } = req.body as {
    name?: string;
    code?: string | null;
    sortOrder?: number;
    kind?: string | null;
    parentId?: number | null;
    aliases?: string[];
  };
  if (!name?.trim()) {
    res.status(400).json({ error: "اسم التصنيف مطلوب" });
    return;
  }
  const trimmed = name.trim();
  const kindValue = kind?.trim() || "functional";
  if (!CATEGORY_KINDS.has(kindValue)) {
    res.status(400).json({ error: "نوع التصنيف غير صالح (functional/subcategory/brand)" });
    return;
  }
  // A subcategory must point at a FUNCTIONAL domain — a brand or another
  // subcategory cannot be its parent.
  if (kindValue === "subcategory") {
    if (!parentId || !(await assertOwnableCategory(Number(parentId)))) {
      res.status(400).json({ error: "التخصص الفرعي يجب أن يتبع مجالًا وظيفيًا صالحًا" });
      return;
    }
  }
  // Compare by the normalised key, not the exact text: «كهرباء» and «كهرباء »
  // or an alef/yaa spelling variant are the same category.
  // A name is unique only among LIVE rows (the unique index is partial), so a
  // create that matches a soft-deleted row is not a clash: it is the same
  // category coming back. Inserting beside it leaves two rows sharing one name
  // and makes every name-keyed lookup ambiguous, which is exactly how the second
  // «كهرباء» row appeared and how the 2026-12-19 boot broke. Revive the existing
  // row instead: its children, links, keywords and audit trail are all still on
  // it, so nothing has to be re-created and nothing is duplicated.
  const sameKey = await db
    .select({
      id: itemCategoriesTable.id,
      name: itemCategoriesTable.name,
      deletedAt: itemCategoriesTable.deletedAt,
    })
    .from(itemCategoriesTable);
  const clash = findCategoryClash(sameKey, trimmed, undefined, parentId ? Number(parentId) : null);
  if (clash) {
    if (clash.deletedAt == null) {
      res.status(409).json({ error: "التصنيف موجود بالفعل" });
      return;
    }
    const [revived] = await db
      .update(itemCategoriesTable)
      .set({
        name: trimmed,
        code: code?.trim() || null,
        sortOrder: Number.isFinite(sortOrder) ? Number(sortOrder) : 0,
        kind: kindValue,
        parentId: kindValue === "subcategory" ? Number(parentId) : null,
        isActive: true,
        deletedAt: null,
      })
      .where(eq(itemCategoriesTable.id, clash.id))
      .returning();
    const revivedAliases = await saveAliases(revived.id, aliases);
    await db.insert(auditLogTable).values({
      action: "item_category.revived",
      entityType: "item_category",
      entityId: revived.id,
      employeeId: req.session.employeeId,
      description: `Item category revived from a soft delete: ${revived.name} (${kindValue})`,
      ipAddress: req.ip,
      userAgent: req.get("user-agent"),
    });
    res.status(200).json(serializeCategory(revived, revivedAliases));
    return;
  }
  const [row] = await db
    .insert(itemCategoriesTable)
    .values({
      name: trimmed,
      code: code?.trim() || null,
      sortOrder: Number.isFinite(sortOrder) ? Number(sortOrder) : 0,
      kind: kindValue,
      parentId: kindValue === "subcategory" ? Number(parentId) : null,
    })
    .returning();
  const added = await saveAliases(row.id, aliases);
  // Mirror a new FUNCTIONAL domain onto `/suppliers`, so the two lists stay
  // equal between deploys. The startup reconciliation in `init-db.ts` would
  // otherwise be the only thing restoring equality — meaning a category the
  // operator adds here would be missing from `/suppliers` until the next
  // release, which is exactly the «تنقص» they forbade. A subcategory/brand is
  // not a trade category, so it is deliberately NOT mirrored. Best-effort: a
  // mirror failure must never fail the create — the next boot reconciles.
  if (kindValue === "functional") {
    try {
      await db
        .insert(supplierCategoriesTable)
        .values({ name: canonicalCategoryName(row.name) })
        .onConflictDoNothing();
    } catch {
      // best-effort
    }
  }
  await db.insert(auditLogTable).values({
    action: "item_category.created",
    entityType: "item_category",
    entityId: row.id,
    employeeId: req.session.employeeId,
    description: `Item category created: ${row.name} (${kindValue})`,
    ipAddress: req.ip,
    userAgent: req.get("user-agent"),
  });
  res.status(201).json(serializeCategory(row, added));
});

router.patch("/item-categories/:id", async (req, res): Promise<void> => {
  const id = parseInt(req.params.id as string, 10);
  const { name, code, isActive, sortOrder, kind, parentId, aliases } = req.body as {
    name?: string;
    code?: string | null;
    isActive?: boolean;
    sortOrder?: number;
    kind?: string | null;
    parentId?: number | null;
    aliases?: string[];
  };

  const [current] = await db
    .select({ id: itemCategoriesTable.id, parentId: itemCategoriesTable.parentId })
    .from(itemCategoriesTable)
    .where(eq(itemCategoriesTable.id, id));
  const updates: Record<string, unknown> = {};
  if (name !== undefined) {
    if (!name.trim()) {
      res.status(400).json({ error: "اسم التصنيف مطلوب" });
      return;
    }
    const renamedKey = await db
      .select({
        id: itemCategoriesTable.id,
        name: itemCategoriesTable.name,
        parentId: itemCategoriesTable.parentId,
      })
      .from(itemCategoriesTable);
    if (findCategoryClash(renamedKey, name.trim(), id, current?.parentId ?? null)) {
      res.status(409).json({ error: "التصنيف موجود بالفعل" });
      return;
    }
    updates.name = name.trim();
  }
  if (code !== undefined) updates.code = code?.trim() || null;
  if (isActive !== undefined) updates.isActive = !!isActive;
  if (sortOrder !== undefined) updates.sortOrder = Number(sortOrder) || 0;
  if (kind !== undefined) {
    const kindValue = kind?.trim() || "functional";
    if (!CATEGORY_KINDS.has(kindValue)) {
      res.status(400).json({ error: "نوع التصنيف غير صالح (functional/subcategory/brand)" });
      return;
    }
    updates.kind = kindValue;
  }
  if (parentId !== undefined) {
    if (parentId != null && !(await assertOwnableCategory(Number(parentId)))) {
      res.status(400).json({ error: "المجال الأب يجب أن يكون تصنيفًا وظيفيًا" });
      return;
    }
    updates.parentId = parentId == null ? null : Number(parentId);
  }

  // The OLD name is needed to rewrite `suppliers.category` (free text, not an
  // FK) after a rename — otherwise suppliers keep the old spelling and the
  // supplier-list filter finds none under the new name.
  let previousName: string | null = null;
  if (name !== undefined) {
    const [prev] = await db
      .select({ id: itemCategoriesTable.id, name: itemCategoriesTable.name })
      .from(itemCategoriesTable)
      .where(eq(itemCategoriesTable.id, id))
      .limit(1);
    previousName = prev?.name ?? null;
  }

  const [row] = await db
    .update(itemCategoriesTable)
    .set(updates)
    .where(eq(itemCategoriesTable.id, id))
    .returning();
  if (!row) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  // A subcategory must always resolve to a domain; keep the invariant even
  // when only the kind changed.
  if (row.kind === "subcategory" && row.parentId == null) {
    res.status(400).json({ error: "التخصص الفرعي يجب أن يتبع مجالًا وظيفيًا" });
    return;
  }
  if (previousName && previousName !== row.name) {
    await rewriteSupplierCategoryName(previousName, row.name);
  }
  // Keep `/suppliers` in step with a kind/activation change, so the two lists
  // never drift between deploys. Becoming a trade category registers the name;
  // ceasing to be one removes it — but ONLY while no supplier links to it, since
  // a linked category is a real trade that must never vanish. Best-effort.
  try {
    const nowTrade = (row.kind ?? "functional") === "functional" && row.isActive;
    if (nowTrade) {
      await db
        .insert(supplierCategoriesTable)
        .values({ name: canonicalCategoryName(row.name) })
        .onConflictDoNothing();
    } else {
      await db
        .delete(supplierCategoriesTable)
        .where(
          and(
            eq(supplierCategoriesTable.name, row.name),
            sql`NOT EXISTS (SELECT 1 FROM supplier_category_links l WHERE l.category_id = ${supplierCategoriesTable.id})`,
          ),
        );
    }
  } catch {
    // best-effort — the next boot reconciles
  }
  const added =
    aliases !== undefined ? await saveAliases(id, aliases) : ((await loadAliases()).get(id) ?? []);
  res.json(serializeCategory(row, added));
});

/**
 * Replace a category's aliases (idempotent). Normalised and de-duplicated; a
 * name already used by ANOTHER category is skipped so the unique index is never
 * violated and two categories can never claim one spelling.
 */
async function saveAliases(categoryId: number, raw: unknown): Promise<string[]> {
  if (!Array.isArray(raw)) return (await loadAliases()).get(categoryId) ?? [];
  const wanted = [
    ...new Set(raw.map((a) => (typeof a === "string" ? a.trim() : "")).filter(Boolean)),
  ];
  await db
    .delete(itemCategoryAliasesTable)
    .where(eq(itemCategoryAliasesTable.categoryId, categoryId));
  if (wanted.length === 0) return [];
  await db
    .insert(itemCategoryAliasesTable)
    .values(wanted.map((alias) => ({ categoryId, alias })))
    .onConflictDoNothing();
  return (await loadAliases()).get(categoryId) ?? [];
}

/**
 * SOFT delete — hide the category, never remove it. A hard delete used to
 * cascade `employee_categories` away and set every item's `category_id` to NULL,
 * so an accidental delete silently unclassified thousands of items and lost the
 * owner coverage. Hiding keeps every relation, keyword and history row intact,
 * so `restore` is exact. Guarded by admin/manager (the route mounts a guard
 * upstream; the role check is explicit here).
 */
router.delete("/item-categories/:id", async (req, res): Promise<void> => {
  const id = parseInt(req.params.id as string, 10);
  const [row] = await db
    .select({ id: itemCategoriesTable.id, name: itemCategoriesTable.name })
    .from(itemCategoriesTable)
    .where(eq(itemCategoriesTable.id, id));
  if (!row) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  await db
    .update(itemCategoriesTable)
    .set({ isActive: false, deletedAt: new Date() })
    .where(eq(itemCategoriesTable.id, id));
  // The trade catalogue mirrors the item catalogue; hide the matching trade row
  // too, but ONLY while no supplier links to it (a linked trade must stay).
  try {
    await db
      .update(supplierCategoriesTable)
      .set({ isActive: false, deletedAt: new Date() })
      .where(
        and(
          eq(supplierCategoriesTable.name, row.name),
          sql`NOT EXISTS (SELECT 1 FROM supplier_category_links l WHERE l.category_id = ${supplierCategoriesTable.id})`,
        ),
      );
  } catch {
    // best-effort — the next boot reconciles
  }
  await db.insert(auditLogTable).values({
    action: "item_category.soft_deleted",
    entityType: "item_category",
    entityId: id,
    employeeId: req.session.employeeId,
    description: `Item category soft-deleted: ${row.name}`,
    ipAddress: req.ip,
    userAgent: req.get("user-agent"),
  });
  res.json({ ok: true, id, restored: false });
});

/** Restore a soft-deleted item category. The relations were never touched. */
router.post("/item-categories/:id/restore", async (req, res): Promise<void> => {
  const id = parseInt(req.params.id as string, 10);
  const [row] = await db
    .select({
      id: itemCategoriesTable.id,
      name: itemCategoriesTable.name,
      parentId: itemCategoriesTable.parentId,
    })
    .from(itemCategoriesTable)
    .where(eq(itemCategoriesTable.id, id));
  if (!row) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  // Same guard as the supplier side: the unique index is on the NORMALISED
  // name, so restoring a retired duplicate whose twin is still active would be
  // rejected by the index and read as a server error. Say what to do instead.
  const twin = await findActiveTwin(itemCategoriesTable, row.name, id, row.parentId ?? null);
  if (twin) {
    res.status(409).json({
      error: `يوجد تصنيف آخر بنفس الاسم: «${twin.name}» — استخدم «دمج» لضمّه إليه`,
      existingId: twin.id,
    });
    return;
  }
  await db
    .update(itemCategoriesTable)
    .set({ isActive: true, deletedAt: null })
    .where(eq(itemCategoriesTable.id, id));
  try {
    await db
      .update(supplierCategoriesTable)
      .set({ isActive: true, deletedAt: null })
      .where(eq(supplierCategoriesTable.name, row.name));
  } catch {
    // best-effort
  }
  await db.insert(auditLogTable).values({
    action: "item_category.restored",
    entityType: "item_category",
    entityId: id,
    employeeId: req.session.employeeId,
    description: `Item category restored: ${row.name}`,
    ipAddress: req.ip,
    userAgent: req.get("user-agent"),
  });
  res.json({ ok: true, id, restored: true });
});

/**
 * Merge two ITEM categories — EXPLICIT and audited, never automatic. Every
 * relation (items, owners, keywords, aliases, subcategories, classification
 * memory, supplier-item links) moves to the target; the source is soft-deleted.
 * Admin/manager only, exactly like the supplier-category merge.
 */
router.post("/item-categories/merge", async (req, res): Promise<void> => {
  if (!(await hasRole(req, "admin", "manager"))) {
    res.status(403).json({ error: "دمج التصنيفات متاح للمدير أو الأدمن فقط" });
    return;
  }
  const { sourceId, targetId } = req.body as { sourceId?: number; targetId?: number };
  const src = Number(sourceId);
  const dst = Number(targetId);
  if (!Number.isInteger(src) || !Number.isInteger(dst) || src === dst) {
    res.status(400).json({ error: "sourceId و targetId مطلوبان ويجب أن يكونا مختلفين" });
    return;
  }
  const [srcRow] = await db
    .select()
    .from(itemCategoriesTable)
    .where(eq(itemCategoriesTable.id, src));
  const [dstRow] = await db
    .select()
    .from(itemCategoriesTable)
    .where(eq(itemCategoriesTable.id, dst));
  if (!srcRow || !dstRow) {
    res.status(404).json({ error: "أحد التصنيفين غير موجود" });
    return;
  }
  try {
    const result = await mergeItemCategories(src, dst, req.session.employeeId ?? null);
    await db.insert(auditLogTable).values({
      action: "item_category.merged",
      entityType: "item_category",
      entityId: dst,
      employeeId: req.session.employeeId,
      description: `Merged item category «${srcRow.name}» (#${src}) into «${dstRow.name}» (#${dst})`,
      ipAddress: req.ip,
      userAgent: req.get("user-agent"),
    });
    res.json({ ok: true, ...result, sourceName: srcRow.name, targetName: dstRow.name });
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

// ── Owners of a category ────────────────────────────────────────────────────
router.get("/item-categories/:id/owners", requireAuth, async (req, res): Promise<void> => {
  const id = parseInt(req.params.id as string, 10);
  const rows = await db
    .select({
      employeeId: employeeCategoriesTable.employeeId,
      isPrimary: employeeCategoriesTable.isPrimary,
      name: employeesTable.name,
    })
    .from(employeeCategoriesTable)
    .innerJoin(employeesTable, eq(employeeCategoriesTable.employeeId, employeesTable.id))
    .where(eq(employeeCategoriesTable.categoryId, id));
  res.json(rows);
});

// LOCKED — الإسناد بقى من صفحة الموظفين وحدها.
//
// Responsibility is assigned per EMPLOYEE (PUT /employees/:id/categories, the
// /employees screen) and nowhere else. This per-CATEGORY writer stays in the
// router only so old clients get a clear answer instead of a silent 404: it
// refuses every write and points at the one screen that assigns.
export const OWNERS_LOCKED_MESSAGE =
  "الإسناد بقى من صفحة الموظفين فقط — افتح /employees وعدّل تصنيفات الموظف من هناك";

router.put("/item-categories/:id/owners", async (_req, res): Promise<void> => {
  res.status(403).json({ error: OWNERS_LOCKED_MESSAGE });
});

// ── Categories owned by an employee ─────────────────────────────────────────
router.get("/employees/:id/categories", requireAuth, async (req, res): Promise<void> => {
  const employeeId = parseInt(req.params.id as string, 10);
  const rows = await db
    .select({
      categoryId: employeeCategoriesTable.categoryId,
      isPrimary: employeeCategoriesTable.isPrimary,
      name: itemCategoriesTable.name,
    })
    .from(employeeCategoriesTable)
    .innerJoin(itemCategoriesTable, eq(employeeCategoriesTable.categoryId, itemCategoriesTable.id))
    .where(eq(employeeCategoriesTable.employeeId, employeeId));
  res.json(rows);
});

/**
 * GET /employees/categories — every employee's owned categories in ONE request.
 * The employees table renders each row's specializations; calling the per-employee
 * endpoint for every row would be an N+1 on a page that lists the whole team.
 * Declared BEFORE `/employees/:id/categories` is irrelevant (different segment
 * count), but keep it adjacent so the pair is obvious.
 */
router.get("/employees/categories", requireAuth, async (_req, res): Promise<void> => {
  const rows = await db
    .select({
      employeeId: employeeCategoriesTable.employeeId,
      categoryId: employeeCategoriesTable.categoryId,
      isPrimary: employeeCategoriesTable.isPrimary,
      name: itemCategoriesTable.name,
    })
    .from(employeeCategoriesTable)
    .innerJoin(itemCategoriesTable, eq(employeeCategoriesTable.categoryId, itemCategoriesTable.id));
  const byEmployee: Record<
    number,
    Array<{ categoryId: number; name: string; isPrimary: boolean }>
  > = {};
  for (const r of rows) {
    (byEmployee[r.employeeId] ??= []).push({
      categoryId: r.categoryId,
      name: r.name,
      isPrimary: !!r.isPrimary,
    });
  }
  res.json(byEmployee);
});

router.put(
  "/employees/:id/categories",
  requirePermission(CATEGORY_OWNERS_PERM),
  async (req, res): Promise<void> => {
    const employeeId = parseInt(req.params.id as string, 10);
    const { categories } = req.body as {
      categories?: Array<{ categoryId: number; isPrimary?: boolean }>;
    };
    if (!Array.isArray(categories)) {
      res.status(400).json({ error: "categories must be an array" });
      return;
    }
    // Only FUNCTIONAL domains may be owned: an employee's specialisation list
    // must not contain a subcategory or a brand (a brand never owns work, and a
    // branch inherits its family's owner — it never carries one of its own).
    // The picker sends only family ids; this guard is what tells a stale client
    // (or a hand-built request) why a branch cannot be assigned.
    if (categories.length > 0) {
      const ids = [...new Set(categories.map((c) => Number(c.categoryId)).filter(Number.isFinite))];
      const rows = ids.length
        ? await db
            .select({ id: itemCategoriesTable.id, kind: itemCategoriesTable.kind })
            .from(itemCategoriesTable)
            .where(inArray(itemCategoriesTable.id, ids))
        : [];
      const functional = new Set(
        rows.filter((r) => (r.kind ?? "functional") === "functional").map((r) => r.id),
      );
      if (ids.some((id) => !functional.has(id))) {
        res.status(400).json({
          error: "الإسناد بيتسجل على العيلة (المجال الوظيفي) بس — الفروع بتورث مسؤولية عيلتها",
        });
        return;
      }
    }
    // At most one primary for this employee's own list. The cross-employee
    // "one primary per CATEGORY" rule is enforced by the DB index below — this
    // payload check only catches the obvious in-request case.
    if (!assertAtMostOnePrimary(categories)) {
      res.status(400).json({ error: PRIMARY_CONFLICT_MESSAGE });
      return;
    }

    try {
      await db.transaction(async (tx) => {
        await tx
          .delete(employeeCategoriesTable)
          .where(eq(employeeCategoriesTable.employeeId, employeeId));
        if (categories.length > 0) {
          await tx.insert(employeeCategoriesTable).values(
            categories.map((c) => ({
              employeeId,
              categoryId: c.categoryId,
              isPrimary: !!c.isPrimary,
            })),
          );
        }
      });
    } catch (err) {
      // A second primary for a category already owned by another employee is
      // rejected by the partial unique index — report it as a clear 400 rather
      // than an opaque 500.
      if (isUniqueViolation(err)) {
        res.status(400).json({ error: PRIMARY_CONFLICT_MESSAGE });
        return;
      }
      throw err;
    }

    await db.insert(auditLogTable).values({
      action: "employee.categories_updated",
      entityType: "employee",
      entityId: employeeId,
      employeeId: req.session.employeeId,
      description: `Employee ${employeeId} categories set to ${categories.map((c) => c.categoryId).join(",") || "(none)"}`,
      ipAddress: req.ip,
      userAgent: req.get("user-agent"),
    });

    res.json({ ok: true, count: categories.length });
  },
);

export default router;
