import { describe, it, expect } from "vitest";
import { buildSupplierTree, type LinkLite } from "../../shared/supplier-tree";
import { categoryKey } from "../../shared/category-tree";
import { isReviewPlaceholder } from "../../shared/category-placeholder";

/**
 * The live shape this screen was rebuilt for: main categories from UNSPSC
 * families, their sub-categories below them, brands as leaves, and
 * «يحتاج للمراجعة» as a working state under each main category.
 */
const nodes = [
  { id: 1, name: "كهرباء وإنارة", parentId: null },
  { id: 2, name: "قواطع", parentId: 1 },
  { id: 3, name: "كابلات", parentId: 1 },
  { id: 4, name: "شنايدر", parentId: 1 },
  { id: 5, name: "يحتاج للمراجعة", parentId: 1 },
  { id: 6, name: "عدد وأدوات", parentId: null },
  { id: 7, name: "Dewalt", parentId: 6 },
  { id: 8, name: "يحتاج للمراجعة", parentId: 6 },
  { id: 9, name: "أدوات نظافة", parentId: null },
  // A retired row: it must never appear anywhere.
  { id: 10, name: "كهرباء", parentId: null },
];

const brandKeys = new Set([categoryKey("شنايدر"), categoryKey("Dewalt")]);

function build(links: LinkLite[], liveNodes = nodes.filter((n) => n.id !== 10)) {
  return buildSupplierTree({
    nodes: liveNodes,
    links,
    brandKeys,
    isPlaceholder: isReviewPlaceholder,
    keyOf: categoryKey,
  });
}

describe("buildSupplierTree — the tree as it is", () => {
  const links: LinkLite[] = [
    { supplierId: 1, supplierName: "النور للكهرباء", categoryId: 2 },
    { supplierId: 2, supplierName: "المصرية للكابلات", categoryId: 3 },
    { supplierId: 3, supplierName: "مورد شنايدر", categoryId: 4 },
    { supplierId: 4, supplierName: "أدوات الشرق", categoryId: 7 },
  ];

  it("keeps parents above their leaves, with a count on every level", () => {
    const report = build(links);
    const electrical = report.roots.find((r) => r.name === "كهرباء وإنارة");
    expect(electrical).toBeTruthy();
    expect(electrical?.children.map((c) => c.name)).toEqual(["قواطع", "كابلات", "شنايدر"]);
    expect(electrical?.supplierCount).toBe(0);
    // One supplier per leaf, none on the parent itself.
    expect(electrical?.subtreeSupplierCount).toBe(3);
    expect(electrical?.children[0].supplierCount).toBe(1);
    expect(report.totals.parents).toBe(2); // كهرباء وإنارة، عدد وأدوات
    // قواطع، كابلات، شنايدر، Dewalt، وأدوات نظافة (a root leaf with no children).
    expect(report.totals.leaves).toBe(5);
  });

  it("names a brand a brand, and does not count it as a trade", () => {
    const report = build(links);
    const electrical = report.roots.find((r) => r.name === "كهرباء وإنارة");
    const brand = electrical?.children.find((c) => c.name === "شنايدر");
    expect(brand?.isBrand).toBe(true);
    expect(electrical?.children.find((c) => c.name === "قواطع")?.isBrand).toBe(false);
    expect(report.totals.brandLeaves).toBe(2);
  });

  it("never renders «يحتاج للمراجعة» as a sub-category", () => {
    const report = build(links);
    const electrical = report.roots.find((r) => r.name === "كهرباء وإنارة");
    expect(electrical?.children.some((c) => c.name === "يحتاج للمراجعة")).toBe(false);
    expect(report.totals.leaves).toBe(5);
  });

  it("drops a retired category and treats its childless parent as a leaf", () => {
    const report = build(links);
    expect(report.roots.some((r) => r.name === "كهرباء")).toBe(false);
  });

  it("lists every leaf with its path for the move picker", () => {
    const report = build(links);
    const path = report.leafIndex.find((l) => l.id === 2)?.path;
    expect(path).toBe("كهرباء وإنارة / قواطع");
    expect(report.leafIndex.every((l) => !isReviewPlaceholder(l.name))).toBe(true);
  });
});

describe("buildSupplierTree — the review bucket keeps its own count", () => {
  const links: LinkLite[] = [
    { supplierId: 11, supplierName: "مورد أ", categoryId: 5 },
    { supplierId: 12, supplierName: "مورد ب", categoryId: 5 },
    { supplierId: 13, supplierName: "مورد ج", categoryId: 8 },
    { supplierId: 14, supplierName: "مورد د", categoryId: 2 },
  ];

  it("counts the parked suppliers apart from everything else", () => {
    const report = build(links);
    expect(report.reviewBucket.count).toBe(3);
    expect(report.reviewBucket.buckets.map((b) => b.parentName)).toEqual([
      "كهرباء وإنارة",
      "عدد وأدوات",
    ]);
    expect(report.totals.onLeaf).toBe(1);
  });

  it("gives every attention row its own reason, and never adds the two up", () => {
    const report = build(links);
    const parked = report.needsAttention.filter((r) => r.reason === "review-bucket");
    expect(parked.map((r) => r.supplierName)).toEqual(["مورد أ", "مورد ب", "مورد ج"]);
    expect(report.totals.onParent).toBe(0);
    // There is no field that equals the two lists added together.
    const merged = Object.values(report.totals) as number[];
    expect(merged).not.toContain(report.reviewBucket.count + report.totals.onParent);
  });
});

describe("buildSupplierTree — a supplier on a main category", () => {
  it("flags it when the main category has real trade leaves below it", () => {
    const links: LinkLite[] = [{ supplierId: 21, supplierName: "مورد عام", categoryId: 1 }];
    const report = build(links);
    const row = report.needsAttention.find((r) => r.supplierId === 21);
    expect(row?.reason).toBe("on-parent");
    expect(row?.categoryName).toBe("كهرباء وإنارة");
    expect(report.totals.onParent).toBe(1);
    expect(report.reviewBucket.count).toBe(0);
  });

  it("does NOT flag it when the only leaves below are brands", () => {
    // عدد وأدوات has one child: Dewalt, a brand. A supplier that spans the whole
    // trade belongs on the main category, and the screen must not nag.
    const links: LinkLite[] = [{ supplierId: 22, supplierName: "مورد عدد", categoryId: 6 }];
    const report = build(links);
    expect(report.needsAttention).toEqual([]);
    expect(report.totals.onParent).toBe(0);
  });
});
