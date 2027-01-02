import { describe, expect, it } from "vitest";
import {
  flattenItemCategoryTree,
  itemCategoryChoicesWith,
  itemCategoryLabel,
  type ItemCategoryTreeSegment,
} from "@/lib/item-category-tree";

/**
 * The item pickers used to be fed from `/api/item-categories`, which answers
 * with the FUNCTIONAL FAMILIES only. A line sitting on a branch therefore had a
 * value that was not among the options, and the screen opened on «بلا تصنيف».
 * These tests pin the rule that makes the full tree selectable.
 */
const segments: ItemCategoryTreeSegment[] = [
  {
    id: 7426,
    name: "Defense and Law Enforcement — أمن وسلامة",
    families: [
      {
        id: 7086,
        name: "سلامة عامة وتحكم",
        kind: "functional",
        branches: [
          { id: 7301, name: "سلامة مائية", kind: "subcategory" },
          { id: 7400, name: "علامة تجارية", kind: "brand" },
        ],
      },
    ],
  },
];

describe("flattenItemCategoryTree", () => {
  it("offers families and branches, and drops segments and brands", () => {
    const flat = flattenItemCategoryTree(segments);
    expect(flat.map((c) => c.id)).toEqual([7086, 7301]);
    expect(flat.find((c) => c.id === 7301)).toMatchObject({
      name: "سلامة مائية",
      depth: 1,
      parentId: 7086,
    });
  });

  it("carries the path so a branch is never a bare name", () => {
    const branch = flattenItemCategoryTree(segments).find((c) => c.id === 7301);
    expect(branch?.path).toBe("أمن وسلامة / سلامة عامة وتحكم / سلامة مائية");
  });

  it("indents a branch under its family in a native select", () => {
    const [family, branch] = flattenItemCategoryTree(segments);
    expect(itemCategoryLabel(family)).toBe("سلامة عامة وتحكم");
    expect(itemCategoryLabel(branch)).toContain("سلامة مائية");
    expect(itemCategoryLabel(branch).length).toBeGreaterThan("سلامة مائية".length);
  });

  it("keeps the current value selectable even when the tree does not carry it", () => {
    const flat = flattenItemCategoryTree(segments);
    const withCurrent = itemCategoryChoicesWith(flat, { id: 9999, name: "تصنيف قديم" });
    expect(withCurrent.map((c) => c.id)).toContain(9999);
    // …and it does not duplicate one the tree already has.
    expect(itemCategoryChoicesWith(flat, { id: 7301, name: "سلامة مائية" })).toHaveLength(2);
  });
});
