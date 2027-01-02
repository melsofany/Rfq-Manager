/**
 * Category TWINS — the item tree and the supplier tree name the same trades.
 *
 * The two trees are separate: `item_categories` is the hierarchy an ITEM is
 * classified into, `supplier_categories` is the bespoke trade tree a SUPPLIER is
 * filed on. They share no identifier, so the only join is the NAME.
 *
 * What the live catalogue holds (checked 2 Jan 2027): 397 live item nodes, 192
 * live supplier nodes, and 174 supplier nodes whose name is EXACTLY the name of
 * one item node. Those exact twins need no judgement — it is the same trade
 * under two trees. Everything else is skipped rather than guessed:
 *   • no twin at all — the 13 supplier leaves the operator still has to place
 *     («أحذية», «خشب», «مسامير», «يحتاج للمراجعة» …);
 *   • more than one twin — two item nodes share that name, so any pick would be
 *     a guess.
 * A wrong twin files a supplier under a category he does not supply, which is
 * worse than an empty suggestion, so ambiguity is reported, never resolved here.
 *
 * Pure on purpose: no database, no HTTP. The routes load the rows, this module
 * decides, and the tests hold the rule.
 */
import { categoryKey } from "./category-tree";

export interface TwinNode {
  id: number;
  name: string;
  parentId?: number | null;
}

export interface TwinPair {
  supplierCategoryId: number;
  itemCategoryId: number;
  name: string;
}

export interface TwinIndex {
  /** One entry per supplier node that has EXACTLY one same-named item node. */
  pairs: TwinPair[];
  /** Supplier nodes whose name matches more than one item node — left alone. */
  ambiguousSupplierCategoryIds: number[];
  itemToSupplier: Map<number, number>;
  supplierToItem: Map<number, number>;
}

/**
 * Index the exact-name correspondence between the two trees.
 *
 * Names are compared with `categoryKey` (case, whitespace, hamza/taa/yaa folds,
 * punctuation), the same key every other category lookup uses — «أحذيه» and
 * «أحذية» are one name, and treating them as two is how duplicate categories
 * appeared in the first place.
 */
export function buildCategoryTwinIndex(
  itemNodes: TwinNode[],
  supplierNodes: TwinNode[],
): TwinIndex {
  const itemsByKey = new Map<string, TwinNode[]>();
  for (const node of itemNodes) {
    const key = categoryKey(node.name);
    if (!key) continue;
    const list = itemsByKey.get(key);
    if (list) list.push(node);
    else itemsByKey.set(key, [node]);
  }

  const pairs: TwinPair[] = [];
  const ambiguousSupplierCategoryIds: number[] = [];
  const itemToSupplier = new Map<number, number>();
  const supplierToItem = new Map<number, number>();

  for (const supplierNode of supplierNodes) {
    const key = categoryKey(supplierNode.name);
    if (!key) continue;
    const candidates = itemsByKey.get(key) ?? [];
    if (candidates.length === 0) continue;
    if (candidates.length > 1) {
      ambiguousSupplierCategoryIds.push(supplierNode.id);
      continue;
    }
    const item = candidates[0];
    // Two supplier nodes may carry the same name (the live catalogue has such
    // duplicates). Keep the FIRST one and leave the rest ambiguous, so the
    // item→supplier direction never depends on row order.
    if (itemToSupplier.has(item.id)) {
      ambiguousSupplierCategoryIds.push(supplierNode.id);
      continue;
    }
    pairs.push({
      supplierCategoryId: supplierNode.id,
      itemCategoryId: item.id,
      name: item.name,
    });
    itemToSupplier.set(item.id, supplierNode.id);
    supplierToItem.set(supplierNode.id, item.id);
  }

  return { pairs, ambiguousSupplierCategoryIds, itemToSupplier, supplierToItem };
}

/**
 * The twin of each given ITEM category. Categories with no twin come back in
 * `unmatchedItemCategoryIds` — the caller must fall back to its own behaviour
 * for those rather than inventing a branch.
 */
export function twinPairsForItemCategories(
  index: TwinIndex,
  itemCategoryIds: number[],
): { pairs: TwinPair[]; unmatchedItemCategoryIds: number[] } {
  const wanted = [...new Set(itemCategoryIds.filter((id) => Number.isFinite(id)))];
  const pairs: TwinPair[] = [];
  const unmatchedItemCategoryIds: number[] = [];
  for (const id of wanted) {
    const supplierCategoryId = index.itemToSupplier.get(id);
    if (supplierCategoryId == null) {
      unmatchedItemCategoryIds.push(id);
      continue;
    }
    const pair = index.pairs.find((p) => p.itemCategoryId === id);
    if (pair) pairs.push(pair);
  }
  return { pairs, unmatchedItemCategoryIds };
}

export interface BackfillPlan {
  /** The exact-name pairs the backfill may use. */
  pairs: TwinPair[];
  /** Supplier nodes whose name matches more than one item node — untouched. */
  ambiguousSupplierCategoryIds: number[];
  /** Rows to insert, de-duplicated by (supplier, item category). */
  rows: Array<{ supplierId: number; categoryId: number }>;
  /** Pairs that carry no supplier at all (nothing to link). */
  pairsWithNoSuppliers: number;
  /** Suppliers that gain at least one link. */
  suppliersCovered: number;
}

/**
 * Plan the supplier → item-category backfill from the exact-name twins ONLY.
 *
 * Input `links` are the suppliers' TRADE-category rows (`supplier_category_links`):
 * a supplier filed on «كابلات» is linked to the ITEM category named «كابلات».
 * That is the whole rule — no keyword matching, no similarity score, no guess
 * for a supplier whose trade has no twin.
 */
export function planSupplierItemCategoryBackfill(
  index: TwinIndex,
  links: Array<{ supplierId: number; categoryId: number }>,
): BackfillPlan {
  const suppliersByCategory = new Map<number, number[]>();
  for (const link of links) {
    const list = suppliersByCategory.get(link.categoryId);
    if (list) list.push(link.supplierId);
    else suppliersByCategory.set(link.categoryId, [link.supplierId]);
  }

  const seen = new Set<string>();
  const rows: Array<{ supplierId: number; categoryId: number }> = [];
  const covered = new Set<number>();
  let pairsWithNoSuppliers = 0;

  for (const pair of index.pairs) {
    const suppliers = suppliersByCategory.get(pair.supplierCategoryId) ?? [];
    if (suppliers.length === 0) {
      pairsWithNoSuppliers += 1;
      continue;
    }
    for (const supplierId of suppliers) {
      const key = `${supplierId}:${pair.itemCategoryId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push({ supplierId, categoryId: pair.itemCategoryId });
      covered.add(supplierId);
    }
  }

  return {
    pairs: index.pairs,
    ambiguousSupplierCategoryIds: index.ambiguousSupplierCategoryIds,
    rows,
    pairsWithNoSuppliers,
    suppliersCovered: covered.size,
  };
}
