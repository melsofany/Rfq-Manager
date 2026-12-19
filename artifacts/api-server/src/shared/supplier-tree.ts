/**
 * The supplier tree report — ONE shape for Suppliers → Categories.
 *
 * What the screen must answer, in the operator's words:
 *   • «إيه شكل الشجرة دلوقتي؟» — the tree as it IS: every main category with its
 *     sub-categories, and how many suppliers each level holds.
 *   • «مين محتاج مراجعة، وليه؟» — one row per supplier, each carrying its OWN
 *     reason. The old report printed a headline number that added two unrelated
 *     lists together (suppliers parked on «يحتاج للمراجعة» + suppliers sitting on
 *     a main category), so the operator read one number that counted two things
 *     and said «مش فاهم حاجة».
 *
 * The rule this module holds: NO count is ever the sum of two different lists.
 * `reviewBucket.count` counts the bucket, `totals.onParent` counts the other
 * case, and every attention row says which case it is.
 *
 * Two facts about the live catalogue decide the shape:
 *   • «يحتاج للمراجعة» is a WORKING STATE, not a trade. It is a leaf under the
 *     main category it belongs to, so it must not be rendered as a
 *     sub-category and must not be counted as one.
 *   • A BRAND (شنايدر، 3M Scotch، Dewalt، Lowara) is a leaf but not a trade. The
 *     supplier tree carries no `kind`; the item tree is where a brand is
 *     declared (`item_categories.kind = 'brand'`), and the two trees are
 *     mirrors with the same names — so the caller passes the brand names and a
 *     leaf is a brand when its name matches one. Nothing here guesses.
 *
 * Pure on purpose: no database, no HTTP. The route loads the rows, this module
 * decides what the screen shows, and the tests hold the rules.
 */

export interface CategoryNodeLite {
  id: number;
  name: string;
  parentId?: number | null;
}

export interface SupplierLite {
  id: number;
  name: string;
}

/** One supplier ↔ category link, with the supplier's name already joined in. */
export interface LinkLite {
  supplierId: number;
  supplierName: string;
  categoryId: number;
}

/** A node of the tree as the screen renders it — parents expand to their children. */
export interface SupplierTreeNode {
  id: number;
  name: string;
  /** A manufacturer, not a trade (see the note above). */
  isBrand: boolean;
  /** Suppliers filed on THIS node (only a leaf is supposed to hold any). */
  suppliers: SupplierLite[];
  supplierCount: number;
  /** Suppliers anywhere below this node, this node included. */
  subtreeSupplierCount: number;
  children: SupplierTreeNode[];
}

/** One entry of the flat leaf index the move picker searches. */
export interface LeafIndexEntry {
  id: number;
  name: string;
  /** «كهرباء / كابلات» — the leaf alone is ambiguous across branches. */
  path: string;
  parentId: number | null;
  parentName: string | null;
  isBrand: boolean;
}

/** Why a supplier is on the attention list. Two cases, never merged. */
export type AttentionReason = "review-bucket" | "on-parent";

export interface AttentionRow {
  supplierId: number;
  supplierName: string;
  reason: AttentionReason;
  /** Where the supplier sits now. */
  categoryId: number;
  categoryName: string;
  /** The main category above it, when there is one. */
  parentId: number | null;
  parentName: string | null;
}

export interface ReviewBucketEntry {
  id: number;
  parentId: number | null;
  parentName: string | null;
  suppliers: SupplierLite[];
  count: number;
}

export interface SupplierTreeReport {
  /** The tree, roots only; every node carries its subtree. */
  roots: SupplierTreeNode[];
  reviewBucket: {
    /** Suppliers parked on «يحتاج للمراجعة» — its OWN count. */
    count: number;
    buckets: ReviewBucketEntry[];
  };
  /** One list, every row with its own reason. No combined total is emitted. */
  needsAttention: AttentionRow[];
  /** Every leaf, for the move picker's search. */
  leafIndex: LeafIndexEntry[];
  totals: {
    /** Main categories (nodes with at least one child). */
    parents: number;
    /** Sub-categories — leaves that are not the review bucket. */
    leaves: number;
    /** Of those, the ones that are a manufacturer rather than a trade. */
    brandLeaves: number;
    /** Suppliers filed on a real sub-category. */
    onLeaf: number;
    /** Suppliers sitting on a main category that has real sub-categories. */
    onParent: number;
  };
}

export interface BuildSupplierTreeInput {
  /** LIVE categories only — a soft-deleted row must not appear anywhere. */
  nodes: CategoryNodeLite[];
  links: LinkLite[];
  /** `categoryKey`-normalised names of the categories declared a brand. */
  brandKeys: Set<string>;
  /** True for the «يحتاج للمراجعة» working-state leaf. */
  isPlaceholder: (name: string | null | undefined) => boolean;
  /** `categoryKey`, so a spelling variant still matches its brand declaration. */
  keyOf: (name: string | null | undefined) => string;
}

/**
 * Build the report. Order is stable and readable: main categories by name, and
 * inside each one the real sub-categories first, then brands, then the review
 * bucket — so the operator reads trades before manufacturers.
 */
export function buildSupplierTree(input: BuildSupplierTreeInput): SupplierTreeReport {
  const { nodes, links, brandKeys, isPlaceholder, keyOf } = input;
  const liveIds = new Set(nodes.map((n) => n.id));
  const byId = new Map(nodes.map((n) => [n.id, n]));

  const placeholderIds = new Set(nodes.filter((n) => isPlaceholder(n.name)).map((n) => n.id));

  // Suppliers per category, de-duplicated: the unique index allows one link per
  // (supplier, category), but a stale duplicate must not inflate a count.
  const suppliersOf = new Map<number, Map<number, string>>();
  for (const l of links) {
    if (!liveIds.has(l.categoryId)) continue;
    const map = suppliersOf.get(l.categoryId) ?? new Map<number, string>();
    map.set(l.supplierId, l.supplierName);
    suppliersOf.set(l.categoryId, map);
  }
  const suppliersAt = (id: number): SupplierLite[] =>
    [...(suppliersOf.get(id) ?? new Map<number, string>())]
      .map(([supplierId, name]) => ({ id: supplierId, name }))
      .sort((a, b) => a.name.localeCompare(b.name, "ar"));

  const isBrandNode = (n: CategoryNodeLite) => brandKeys.has(keyOf(n.name));

  // Children of every node, restricted to live rows. A node whose parent is
  // missing is treated as a root rather than dropped.
  const childrenOf = new Map<number, CategoryNodeLite[]>();
  const roots: CategoryNodeLite[] = [];
  for (const n of nodes) {
    if (n.parentId == null || !liveIds.has(n.parentId)) {
      roots.push(n);
      continue;
    }
    const list = childrenOf.get(n.parentId) ?? [];
    list.push(n);
    childrenOf.set(n.parentId, list);
  }

  const order = (list: CategoryNodeLite[]): CategoryNodeLite[] =>
    [...list].sort((a, b) => {
      const rank = (n: CategoryNodeLite) => (placeholderIds.has(n.id) ? 2 : isBrandNode(n) ? 1 : 0);
      const byRank = rank(a) - rank(b);
      if (byRank !== 0) return byRank;
      return a.name.localeCompare(b.name, "ar");
    });

  const build = (node: CategoryNodeLite, seen: Set<number>): SupplierTreeNode => {
    // Defensive: a stray cycle in the adjacency list must not loop forever.
    const guard = new Set(seen);
    guard.add(node.id);
    const children = order(childrenOf.get(node.id) ?? []).filter(
      (c) => !guard.has(c.id) && !placeholderIds.has(c.id),
    );
    const built = children.map((c) => build(c, guard));
    const suppliers = suppliersAt(node.id);
    const subtreeSupplierCount =
      suppliers.length + built.reduce((sum, c) => sum + c.subtreeSupplierCount, 0);
    return {
      id: node.id,
      name: node.name,
      isBrand: isBrandNode(node),
      suppliers,
      supplierCount: suppliers.length,
      subtreeSupplierCount,
      children: built,
    };
  };

  // The bucket is not part of the tree the operator reads: it is its own
  // section, with its own count.
  const treeRoots = order(roots.filter((r) => !placeholderIds.has(r.id))).map((r) =>
    build(r, new Set()),
  );

  const leafIndex: LeafIndexEntry[] = [];
  let parents = 0;
  let leaves = 0;
  let brandLeaves = 0;
  const onLeafSuppliers = new Set<number>();

  const walk = (node: SupplierTreeNode, parent: SupplierTreeNode | null) => {
    if (node.children.length > 0) {
      parents += 1;
    } else {
      leaves += 1;
      if (node.isBrand) brandLeaves += 1;
      for (const s of node.suppliers) onLeafSuppliers.add(s.id);
      leafIndex.push({
        id: node.id,
        name: node.name,
        path: parent ? `${parent.name} / ${node.name}` : node.name,
        parentId: parent?.id ?? null,
        parentName: parent?.name ?? null,
        isBrand: node.isBrand,
      });
    }
    for (const child of node.children) walk(child, node);
  };
  for (const root of treeRoots) walk(root, null);

  // ── The review bucket ────────────────────────────────────────────────────
  const buckets: ReviewBucketEntry[] = [];
  for (const id of placeholderIds) {
    const suppliers = suppliersAt(id);
    if (suppliers.length === 0) continue; // an empty bucket is pruned, not shown
    const parentId = byId.get(id)?.parentId ?? null;
    buckets.push({
      id,
      parentId,
      parentName: parentId != null ? (byId.get(parentId)?.name ?? null) : null,
      suppliers,
      count: suppliers.length,
    });
  }
  buckets.sort(
    (a, b) => b.count - a.count || (a.parentName ?? "").localeCompare(b.parentName ?? "", "ar"),
  );
  const reviewCount = buckets.reduce((n, b) => n + b.count, 0);

  // ── Needs attention: one row per (supplier, reason) ──────────────────────
  const needsAttention: AttentionRow[] = [];
  const pushRow = (
    supplier: SupplierLite,
    reason: AttentionReason,
    category: CategoryNodeLite,
    parent: CategoryNodeLite | null,
  ) => {
    needsAttention.push({
      supplierId: supplier.id,
      supplierName: supplier.name,
      reason,
      categoryId: category.id,
      categoryName: category.name,
      parentId: parent?.id ?? null,
      parentName: parent?.name ?? null,
    });
  };

  for (const bucket of buckets) {
    const node = byId.get(bucket.id) as CategoryNodeLite;
    const parent = bucket.parentId != null ? (byId.get(bucket.parentId) ?? null) : null;
    for (const supplier of bucket.suppliers) pushRow(supplier, "review-bucket", node, parent);
  }

  // A supplier sitting on a MAIN category: only worth flagging when that
  // category really has trade leaves below it. Where its only children are
  // brands, filing on the main category is the honest answer for a supplier
  // that spans the whole trade, and the screen must not nag about it.
  const hasRealTradeLeafBelow = (id: number, seen: Set<number>): boolean => {
    if (seen.has(id)) return false;
    seen.add(id);
    for (const child of childrenOf.get(id) ?? []) {
      if (!liveIds.has(child.id)) continue;
      if (placeholderIds.has(child.id)) continue;
      const grandchildren = (childrenOf.get(child.id) ?? []).filter((g) => liveIds.has(g.id));
      if (grandchildren.length === 0) {
        if (!isBrandNode(child)) return true;
        continue;
      }
      if (hasRealTradeLeafBelow(child.id, seen)) return true;
    }
    return false;
  };

  let onParentCount = 0;
  for (const node of nodes) {
    if (placeholderIds.has(node.id)) continue;
    const children = (childrenOf.get(node.id) ?? []).filter((c) => liveIds.has(c.id));
    if (children.length === 0) continue; // a leaf: filing here is correct
    const suppliers = suppliersAt(node.id);
    if (suppliers.length === 0) continue;
    if (!hasRealTradeLeafBelow(node.id, new Set())) continue;
    const parent = node.parentId != null ? (byId.get(node.parentId) ?? null) : null;
    for (const supplier of suppliers) {
      pushRow(supplier, "on-parent", node, parent);
      onParentCount += 1;
    }
  }

  // Stable, readable order: the bucket first (it is the bigger pile), then the
  // parent case; inside each, by supplier name.
  const reasonRank = (r: AttentionReason) => (r === "review-bucket" ? 0 : 1);
  needsAttention.sort(
    (a, b) =>
      reasonRank(a.reason) - reasonRank(b.reason) ||
      a.supplierName.localeCompare(b.supplierName, "ar"),
  );

  return {
    roots: treeRoots,
    reviewBucket: { count: reviewCount, buckets },
    needsAttention,
    leafIndex: leafIndex.sort((a, b) => a.path.localeCompare(b.path, "ar")),
    totals: {
      parents,
      leaves,
      brandLeaves,
      onLeaf: onLeafSuppliers.size,
      onParent: onParentCount,
    },
  };
}
