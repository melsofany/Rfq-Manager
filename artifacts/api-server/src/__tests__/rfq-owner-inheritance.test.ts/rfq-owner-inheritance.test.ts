import { describe, it, expect } from "vitest";
import { resolveOwnershipCategoryId, type CategorySeed } from "../modules/rfq/classification";
import { planAssignmentRepairs } from "../modules/rfq/assignment-repair";

/**
 * The catalogue is a two-level tree (أب/فرعي) and the responsibility sits on the
 * PARENT: «الإسناد على الأب والفرعي يتبع». These tests pin that an item filed
 * under a leaf is owned by the parent's employee, that a leaf's own owner still
 * wins, and that a brand never owns anything.
 */
const CATS: CategorySeed[] = [
  { id: 100, code: null, name: "مواسير وتكييف ومياه", kind: "functional", parentId: null },
  { id: 101, code: null, name: "مواسير ووصلات", kind: "functional", parentId: 100 },
  { id: 102, code: null, name: "تبريد وتكييف", kind: "functional", parentId: 100 },
  { id: 103, code: null, name: "قطع غيار طلمبات", kind: "subcategory", parentId: 101 },
  { id: 104, code: null, name: "Siemens", kind: "brand", parentId: null },
  { id: 200, code: null, name: "كهرباء وإنارة", kind: "functional", parentId: null },
];

const owned = (ids: number[]) => (id: number) => ids.includes(id);

describe("resolveOwnershipCategoryId", () => {
  it("gives a leaf its parent's owner when the leaf has none of its own", () => {
    expect(resolveOwnershipCategoryId(101, CATS, owned([100]))).toBe(100);
    expect(resolveOwnershipCategoryId(102, CATS, owned([100]))).toBe(100);
  });

  it("keeps a leaf's own owner ahead of the parent's", () => {
    expect(resolveOwnershipCategoryId(101, CATS, owned([100, 101]))).toBe(101);
    expect(resolveOwnershipCategoryId(102, CATS, owned([100, 102]))).toBe(102);
  });

  it("walks past an unowned intermediate to the nearest owned ancestor", () => {
    // 103 → 101 (unowned) → 100 (owned)
    expect(resolveOwnershipCategoryId(103, CATS, owned([100]))).toBe(100);
    // 103 → 101 (owned)
    expect(resolveOwnershipCategoryId(103, CATS, owned([101]))).toBe(101);
  });

  it("never lets a brand own work, even when someone named it", () => {
    expect(resolveOwnershipCategoryId(104, CATS, owned([104]))).toBeNull();
    expect(resolveOwnershipCategoryId(104, CATS, owned([104, 200]))).toBeNull();
  });

  it("returns null when nothing in the chain is owned", () => {
    expect(resolveOwnershipCategoryId(102, CATS, owned([200]))).toBeNull();
    expect(resolveOwnershipCategoryId(101, CATS, owned([]))).toBeNull();
  });

  it("stops on a cycle instead of looping", () => {
    const cycle: CategorySeed[] = [
      { id: 1, code: null, name: "أ", kind: "functional", parentId: 2 },
      { id: 2, code: null, name: "ب", kind: "functional", parentId: 1 },
    ];
    expect(resolveOwnershipCategoryId(1, cycle, owned([]))).toBeNull();
  });
});

describe("planAssignmentRepairs with a parent owner", () => {
  const owners = [{ employeeId: 717, categoryId: 100, isPrimary: true }];

  it("does not call an item unowned when its PARENT carries the owner", () => {
    const plan = planAssignmentRepairs({
      items: [{ id: 1, categoryId: 101, cancelled: false }],
      assignments: [],
      categories: CATS,
      owners,
    });
    expect(plan.noOwner).toEqual([]);
  });

  it("assigns the parent's employee to a line that had no owner", () => {
    const plan = planAssignmentRepairs({
      items: [{ id: 1, categoryId: 102, cancelled: false }],
      assignments: [
        { id: 10, customerRfqItemId: 1, categoryId: 102, employeeId: null, source: "auto" },
      ],
      categories: CATS,
      owners,
    });
    expect(plan.noOwner).toEqual([]);
    expect(plan.repairs).toHaveLength(1);
    expect(plan.repairs[0].to).toEqual({ categoryId: 102, employeeId: 717 });
  });
});
