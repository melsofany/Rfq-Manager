/**
 * Category PATH — «القطاع / العيلة / الفرع»
 *
 * The catalogue is three levels: a UNSPSC segment, the families inside it, and
 * optional branches under a family. Responsibility is assigned at family or
 * branch level, but the operator reads a line's category as the whole path, so
 * every surface that shows a category shows where it sits.
 *
 * One read per request, never one per row.
 */
import { db, itemCategoriesTable } from "@workspace/db";
import { eq } from "drizzle-orm";

export interface CategoryNode {
  id: number;
  name: string;
  kind: string | null;
  parentId: number | null;
}

/** id → "القطاع / العيلة / الفرع" for every active category. */
export async function loadCategoryPaths(): Promise<Map<number, string>> {
  const rows = await db
    .select({
      id: itemCategoriesTable.id,
      name: itemCategoriesTable.name,
      kind: itemCategoriesTable.kind,
      parentId: itemCategoriesTable.parentId,
    })
    .from(itemCategoriesTable)
    .where(eq(itemCategoriesTable.isActive, true));
  return buildCategoryPaths(rows);
}

/** Pure form of the same walk, so tests can exercise it without a database. */
export function buildCategoryPaths(rows: CategoryNode[]): Map<number, string> {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const out = new Map<number, string>();
  for (const row of rows) {
    const parts: string[] = [];
    let current: CategoryNode | undefined = row;
    // Four hops is more than the three levels the catalogue has; the guard only
    // stops a cycle from looping forever.
    for (let hop = 0; hop < 4 && current; hop += 1) {
      parts.unshift(current.name);
      current = current.parentId != null ? byId.get(current.parentId) : undefined;
    }
    out.set(row.id, parts.join(" / "));
  }
  return out;
}

/** The last `n` levels of a path, for a table cell that must stay short. */
export function shortCategoryPath(path: string | null | undefined, n = 2): string | null {
  if (!path) return null;
  const parts = path.split(" / ");
  return parts.length <= n ? path : parts.slice(-n).join(" / ");
}
