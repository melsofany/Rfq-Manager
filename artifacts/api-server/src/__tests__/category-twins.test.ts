/**
 * The exact-name correspondence between the item tree and the supplier tree.
 *
 * The live defect this rule prevents: a supplier filed on «كابلات» could not be
 * found from the item category «كابلات», because the two trees share no
 * identifier. The fix is the NAME — but only when the name is unambiguous. A
 * wrong twin files a supplier under a trade he does not supply, so every test
 * here is about what the index REFUSES to pair.
 */
import { describe, it, expect } from "vitest";
import {
  buildCategoryTwinIndex,
  planSupplierItemCategoryBackfill,
  twinPairsForItemCategories,
} from "../shared/category-twins";

const item = (id: number, name: string, parentId: number | null = null) => ({ id, name, parentId });
const supplier = (id: number, name: string, parentId: number | null = null) => ({
  id,
  name,
  parentId,
});

describe("buildCategoryTwinIndex", () => {
  it("pairs a supplier category with the item category of the same name", () => {
    const index = buildCategoryTwinIndex([item(1, "كابلات")], [supplier(101, "كابلات")]);
    expect(index.pairs).toEqual([{ supplierCategoryId: 101, itemCategoryId: 1, name: "كابلات" }]);
    expect(index.itemToSupplier.get(1)).toBe(101);
    expect(index.supplierToItem.get(101)).toBe(1);
  });

  it("treats Arabic spelling variants and stray spaces as the same name", () => {
    const index = buildCategoryTwinIndex([item(1, "أحذية")], [supplier(101, " احذيه ")]);
    expect(index.pairs).toHaveLength(1);
  });

  it("leaves a supplier category with no same-named item category unpaired", () => {
    const index = buildCategoryTwinIndex([item(1, "كابلات")], [supplier(101, "خشب")]);
    expect(index.pairs).toEqual([]);
    expect(index.ambiguousSupplierCategoryIds).toEqual([]);
  });

  it("refuses to pair when two item categories share the name", () => {
    const index = buildCategoryTwinIndex(
      [item(1, "أقفال وأجهزة أمنية", 10), item(2, "أقفال وأجهزة أمنية", 20)],
      [supplier(101, "أقفال وأجهزة أمنية")],
    );
    expect(index.pairs).toEqual([]);
    expect(index.ambiguousSupplierCategoryIds).toEqual([101]);
  });

  it("keeps the first of two supplier categories sharing one item twin", () => {
    const index = buildCategoryTwinIndex(
      [item(1, "كابلات")],
      [supplier(101, "كابلات"), supplier(102, "كابلات")],
    );
    expect(index.pairs.map((p) => p.supplierCategoryId)).toEqual([101]);
    expect(index.ambiguousSupplierCategoryIds).toEqual([102]);
  });

  it("ignores an empty name instead of pairing every blank row together", () => {
    const index = buildCategoryTwinIndex([item(1, "  ")], [supplier(101, "")]);
    expect(index.pairs).toEqual([]);
  });
});

describe("twinPairsForItemCategories", () => {
  it("resolves a twin per item category and reports the ones it cannot", () => {
    const index = buildCategoryTwinIndex(
      [item(1, "كابلات"), item(2, "أجهزة مطبخ منزلية")],
      [supplier(101, "كابلات")],
    );
    const { pairs, unmatchedItemCategoryIds } = twinPairsForItemCategories(index, [1, 2]);
    expect(pairs.map((p) => p.itemCategoryId)).toEqual([1]);
    expect(unmatchedItemCategoryIds).toEqual([2]);
  });

  it("de-duplicates repeated item categories (one request, many lines)", () => {
    const index = buildCategoryTwinIndex([item(1, "كابلات")], [supplier(101, "كابلات")]);
    const { pairs } = twinPairsForItemCategories(index, [1, 1, 1]);
    expect(pairs).toHaveLength(1);
  });
});

describe("planSupplierItemCategoryBackfill", () => {
  it("links each supplier to the item twin of the trade category he is filed on", () => {
    const index = buildCategoryTwinIndex(
      [item(1, "كابلات"), item(2, "مواسير")],
      [supplier(101, "كابلات"), supplier(102, "مواسير")],
    );
    const plan = planSupplierItemCategoryBackfill(index, [
      { supplierId: 7, categoryId: 101 },
      { supplierId: 8, categoryId: 102 },
      { supplierId: 9, categoryId: 102 },
    ]);
    expect(plan.rows).toEqual([
      { supplierId: 7, categoryId: 1 },
      { supplierId: 8, categoryId: 2 },
      { supplierId: 9, categoryId: 2 },
    ]);
    expect(plan.suppliersCovered).toBe(3);
  });

  it("never links a supplier whose trade category has no twin", () => {
    const index = buildCategoryTwinIndex(
      [item(1, "كابلات")],
      [supplier(101, "كابلات"), supplier(102, "خشب")],
    );
    const plan = planSupplierItemCategoryBackfill(index, [{ supplierId: 7, categoryId: 102 }]);
    expect(plan.rows).toEqual([]);
    expect(plan.suppliersCovered).toBe(0);
  });

  it("counts a pair that carries no supplier instead of inventing a row", () => {
    const index = buildCategoryTwinIndex([item(1, "كابلات")], [supplier(101, "كابلات")]);
    const plan = planSupplierItemCategoryBackfill(index, []);
    expect(plan.rows).toEqual([]);
    expect(plan.pairsWithNoSuppliers).toBe(1);
  });

  it("emits one row per (supplier, category) even when two trade categories twin to it", () => {
    // Two supplier categories, one item twin: only the first is paired, so the
    // supplier filed on the duplicate still gets exactly one row.
    const index = buildCategoryTwinIndex(
      [item(1, "كابلات")],
      [supplier(101, "كابلات"), supplier(102, "كابلات")],
    );
    const plan = planSupplierItemCategoryBackfill(index, [
      { supplierId: 7, categoryId: 101 },
      { supplierId: 7, categoryId: 102 },
    ]);
    expect(plan.rows).toEqual([{ supplierId: 7, categoryId: 1 }]);
  });
});
