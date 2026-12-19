/**
 * Supplier ↔ category LINKS — مصدر الحقيقة لتصنيفات المورد
 *
 * `supplier_category_links` is the authoritative relationship between a supplier
 * and its trade categories. `suppliers.category` (free text, comma-separated
 * NAMES, no FK) is kept in step as a backward-compatibility mirror only.
 *
 * Why the link table: with free text, a category rename had to rewrite every
 * supplier row and a category delete left dangling names. With an FK the rename
 * only touches `supplier_categories.name` (the links follow by id) and a delete
 * cascades — so neither operation needs a textual edit.
 */
import { db, supplierCategoryLinksTable, supplierCategoriesTable } from "@workspace/db";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { canonicalCategoryName, categoryKey, categoryPath } from "./category-tree";
import { isReviewPlaceholder } from "./category-placeholder";

export interface SupplierCategoryRef {
  id: number;
  name: string;
  /** The full root→leaf path, e.g. ["كهرباء","كابلات"] — the leaf alone is
   * ambiguous once two branches share a name (both «قطع غيار» and «إضاءة»
   * exist under different parents). */
  path: string[];
}

/**
 * Canonicalise + drop empties + de-duplicate (first spelling wins).
 *
 * Canonicalisation is not cosmetic here: the catalogue's uniqueness index is on
 * the NORMALISED name, and the live duplicate defect was a stray space creating
 * a second row for one trade («معدات  فندقيه» beside «معدات فندقيه»). Trimming
 * and collapsing runs of whitespace is exactly what the index enforces, so a
 * caller cannot hand it a spelling the database will treat as a new category.
 */
export function normalizeCategoryNames(names: string[] | null | undefined): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of names ?? []) {
    const name = canonicalCategoryName(String(raw ?? ""));
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(name);
  }
  return out;
}

/** The legacy comma-joined text for a set of names (write-through mirror). */
export function categoriesToStored(names: string[]): string {
  return normalizeCategoryNames(names).join(",");
}

/**
 * Replace a supplier's category links with exactly `names`.
 *
 * Missing category rows are created first (a supplier may name a category the
 * catalogue does not hold yet), then the supplier's links are reconciled: rows
 * for a removed category are deleted, rows for an added one inserted. Idempotent
 * — re-saving the same set is a no-op. The `suppliers.category` text is NOT
 * touched here; the caller writes it (or the write-through keeps it) so the two
 * representations never diverge within one operation.
 */
export async function saveSupplierCategoryLinks(
  supplierId: number,
  names: string[] | null | undefined,
): Promise<SupplierCategoryRef[]> {
  const wanted = normalizeCategoryNames(names);

  // Ensure every named category exists so the FK can resolve. `ON CONFLICT DO
  // NOTHING` tolerates the concurrent-create race.
  if (wanted.length > 0) {
    await db
      .insert(supplierCategoriesTable)
      .values(wanted.map((name) => ({ name })))
      .onConflictDoNothing();
  }

  const rows = wanted.length
    ? await db
        .select({ id: supplierCategoriesTable.id, name: supplierCategoriesTable.name })
        .from(supplierCategoriesTable)
        .where(inArray(supplierCategoriesTable.name, wanted))
    : [];
  // Preserve the caller's order (the select has no defined order).
  const byName = new Map(rows.map((r) => [r.name.toLowerCase(), r]));
  const refs = wanted
    .map((n) => byName.get(n.toLowerCase()))
    .filter(Boolean) as SupplierCategoryRef[];
  const wantedIds = refs.map((r) => r.id);

  const existing = await db
    .select({
      id: supplierCategoryLinksTable.id,
      categoryId: supplierCategoryLinksTable.categoryId,
    })
    .from(supplierCategoryLinksTable)
    .where(eq(supplierCategoryLinksTable.supplierId, supplierId));

  const existingIds = new Set(existing.map((e) => e.categoryId));
  const toRemove = existing.filter((e) => !wantedIds.includes(e.categoryId));
  const toAdd = wantedIds.filter((id) => !existingIds.has(id));

  if (toRemove.length > 0) {
    await db.delete(supplierCategoryLinksTable).where(
      inArray(
        supplierCategoryLinksTable.id,
        toRemove.map((r) => r.id),
      ),
    );
  }
  if (toAdd.length > 0) {
    await db
      .insert(supplierCategoryLinksTable)
      .values(toAdd.map((categoryId) => ({ supplierId, categoryId })))
      .onConflictDoNothing();
  }

  return refs;
}

/**
 * Load the categories linked to each given supplier, batched (no N+1).
 * A supplier with no links is absent from the map — callers fall back to the
 * legacy text for it.
 */
export async function loadSupplierCategoryMap(
  supplierIds: number[],
): Promise<Map<number, SupplierCategoryRef[]>> {
  const out = new Map<number, SupplierCategoryRef[]>();
  const ids = [...new Set(supplierIds.filter((id) => Number.isFinite(id)))];
  if (ids.length === 0) return out;

  const rows = await db
    .select({
      supplierId: supplierCategoryLinksTable.supplierId,
      id: supplierCategoriesTable.id,
      name: supplierCategoriesTable.name,
    })
    .from(supplierCategoryLinksTable)
    // A retired (soft-deleted or deactivated) category must not reappear in a
    // supplier's list just because a stale link row still points at it: the
    // category was merged away or switched off, so the trade it named is served
    // by its survivor. The link row itself is left alone — history stays exact.
    .innerJoin(
      supplierCategoriesTable,
      and(
        eq(supplierCategoryLinksTable.categoryId, supplierCategoriesTable.id),
        isNull(supplierCategoriesTable.deletedAt),
        eq(supplierCategoriesTable.isActive, true),
      ),
    )
    .where(inArray(supplierCategoryLinksTable.supplierId, ids));

  // ONE read of the whole catalogue to resolve each link's full path — the tree
  // is small (tens of rows) and this avoids a query per link.
  const tree = await db
    .select({
      id: supplierCategoriesTable.id,
      name: supplierCategoriesTable.name,
      parentId: supplierCategoriesTable.parentId,
    })
    .from(supplierCategoriesTable);

  for (const r of rows) {
    const arr = out.get(r.supplierId) ?? [];
    arr.push({ id: r.id, name: r.name, path: categoryPath(tree, r.id) });
    out.set(r.supplierId, arr);
  }
  return out;
}

/**
 * The categories in `names` that are NOT leaves, resolved against the live
 * catalogue. A supplier may only be filed under a leaf (ERPNext's «only leaf
 * nodes are allowed in transaction»), so a caller that receives a non-leaf
 * refuses the write and names it instead of creating an ambiguous link.
 *
 * Returns the offending names in the ORDER they were submitted, so the message
 * reads like the operator's own input. A name that matches no category at all
 * is NOT reported here — a free-typed name is a separate concern and must keep
 * working, because the catalogue is edited by hand.
 */
export async function nonLeafCategoryNames(names: string[]): Promise<string[]> {
  const wanted = normalizeCategoryNames(names);
  if (wanted.length === 0) return [];
  const rows = await db
    .select({
      id: supplierCategoriesTable.id,
      name: supplierCategoriesTable.name,
      parentId: supplierCategoriesTable.parentId,
      deletedAt: supplierCategoriesTable.deletedAt,
    })
    .from(supplierCategoriesTable);
  const nodes = rows
    .filter((r) => r.deletedAt == null)
    .map((r) => ({ id: r.id, name: r.name, parentId: r.parentId }));
  const byKey = new Map(nodes.map((n) => [categoryKey(n.name), n]));
  // A «يحتاج للمراجعة» placeholder is a WORKING STATE, not a grouping node. A
  // trade leaf that happens to carry one must still accept suppliers, so a
  // placeholder child does not count when deciding whether a node is a leaf —
  // otherwise the guard would refuse the very leaves the operators file under.
  const groupingParents = new Set(
    nodes
      .filter((n) => n.parentId != null && !isReviewPlaceholder(n.name))
      .map((n) => n.parentId as number),
  );
  const out: string[] = [];
  for (const name of wanted) {
    const node = byKey.get(categoryKey(name));
    if (!node) continue; // not a catalogued category — out of scope here
    if (groupingParents.has(node.id)) out.push(name);
  }
  return out;
}
