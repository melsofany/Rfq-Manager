/**
 * Item-category tree helpers — تصنيفات البنود
 *
 * The item catalogue is three levels: قطاع (segment) → عيلة (functional family)
 * → فرع (branch / subcategory). `GET /api/item-categories` returns the families
 * ONLY, because that list doubles as the trade list of `/suppliers`; a picker
 * fed from it therefore cannot show the branch an item actually sits on, and a
 * line whose category IS a branch opens on «بلا تصنيف» — the value is not among
 * the options at all.
 *
 * `GET /api/item-categories/tree` returns the whole tree. These helpers flatten
 * it into the ONE list a picker needs, keeping the rule the server enforces:
 *
 *   • a SEGMENT is a grouping, never assignable to an item or a person;
 *   • a BRAND is metadata, not a place an item is filed;
 *   • a FAMILY and a BRANCH both hold items.
 */

export interface ItemCategoryTreeBranch {
  id: number;
  name: string;
  code?: string | null;
  kind?: string | null;
  isActive?: boolean;
  supplierCount?: number;
}

export interface ItemCategoryTreeFamily extends ItemCategoryTreeBranch {
  branches?: ItemCategoryTreeBranch[];
}

export interface ItemCategoryTreeSegment {
  id: number;
  name: string;
  code?: string | null;
  families?: ItemCategoryTreeFamily[];
}

/** One selectable node, with the path it sits on. */
export interface ItemCategoryChoice {
  id: number;
  name: string;
  /** «القطاع / العيلة / الفرع» — what the operator needs to tell two names apart. */
  path: string;
  /** 0 = family, 1+ = branch: how far to indent it under its family. */
  depth: number;
  kind: "functional" | "subcategory" | "brand" | string;
  parentId: number | null;
  code?: string | null;
  isActive?: boolean;
  supplierCount?: number;
}

/** Shorten the stored «English — العربية» segment name to its Arabic half. */
export function shortSegmentName(name: string): string {
  return name.includes(" — ") ? name.split(" — ").slice(-1)[0] : name;
}

/**
 * Every node an item may legally sit on, in tree order.
 *
 * A family comes first, then its branches indented under it. Segments and
 * brands are dropped: the server resolves an item's responsibility from a
 * functional family, and a segment or a brand can never hold one.
 */
export function flattenItemCategoryTree(
  segments: ItemCategoryTreeSegment[] | null | undefined,
): ItemCategoryChoice[] {
  const out: ItemCategoryChoice[] = [];
  for (const segment of segments ?? []) {
    const segmentName = shortSegmentName(segment.name);
    for (const family of segment.families ?? []) {
      const familyKind = family.kind ?? "functional";
      if (familyKind === "segment" || familyKind === "brand") continue;
      const familyPath = `${segmentName} / ${family.name}`;
      out.push({
        id: family.id,
        name: family.name,
        path: familyPath,
        depth: 0,
        kind: familyKind,
        parentId: segment.id,
        code: family.code ?? null,
        isActive: family.isActive,
        supplierCount: family.supplierCount,
      });
      for (const branch of family.branches ?? []) {
        const branchKind = branch.kind ?? "subcategory";
        if (branchKind === "segment" || branchKind === "brand") continue;
        out.push({
          id: branch.id,
          name: branch.name,
          path: `${familyPath} / ${branch.name}`,
          depth: 1,
          kind: branchKind,
          parentId: family.id,
          code: branch.code ?? null,
          isActive: branch.isActive,
          supplierCount: branch.supplierCount,
        });
      }
    }
  }
  return out;
}

/** Indented label for a native <select>: the branch sits under its family. */
export function itemCategoryLabel(choice: { name: string; depth?: number }): string {
  const depth = choice.depth ?? 0;
  if (depth <= 0) return choice.name;
  return `${"\u2003".repeat(depth)}↳ ${choice.name}`;
}

/** Does a node match a search box? Its own name, its family's, or the path. */
export function matchesItemCategory(
  choice: { name: string; path: string },
  query: string,
): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return choice.name.toLowerCase().includes(q) || choice.path.toLowerCase().includes(q);
}

/**
 * The choices for a picker, guaranteeing the CURRENT value is present.
 *
 * An item can sit on a retired node, or on one the tree endpoint does not
 * publish (an inactive family, a brand). Dropping it would make the picker show
 * «بلا تصنيف» for a line that IS classified — the very defect this fixes — so
 * the current value is appended when the tree does not carry it.
 */
export function itemCategoryChoicesWith<
  T extends { id: number; name: string; path?: string; depth?: number; kind?: string },
>(choices: T[], current: { id: number; name: string } | null | undefined): T[] {
  if (!current || current.id == null) return choices;
  if (choices.some((c) => c.id === current.id)) return choices;
  return [
    ...choices,
    {
      id: current.id,
      name: current.name,
      path: current.name,
      depth: 0,
      kind: "functional",
      parentId: null,
    } as unknown as T,
  ];
}
