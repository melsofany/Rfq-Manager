import { describe, it, expect } from "vitest";
import { CATEGORY_REFERENCES, categoryDedupeSql } from "../../shared/category-dedupe";

// The dedupe plan is re-derived on EVERY boot from every row, retired ones
// included, so the SQL it emits has to be idempotent. One entry in UNIQUE_PAIRS
// was written the wrong way round, which sent classifier keywords down the bare
// UPDATE path: that moves every keyword of the loser onto the survivor in one
// statement and collides with the survivor's own row. Measured live on
// 2026-12-19: `duplicate key value violates unique constraint
// "item_category_keywords_category_keyword_uq"`, Key (category_id,
// keyword)=(7232, cable), which aborted the boot of every instance after the
// first one.
const groups = [{ key: "7067::أطراف وتوصيلات كهربائية", survivorId: 7232, loserIds: [3] }];

describe("categoryDedupeSql", () => {
  it("moves classifier keywords by copy-then-delete, never a bare UPDATE", () => {
    const stmts = categoryDedupeSql("item_categories", CATEGORY_REFERENCES.item, groups, {
      parentColumn: true,
    });
    const keyword = stmts.filter((s) => s.includes("item_category_keywords"));
    expect(keyword).toHaveLength(2);
    expect(keyword[0]).toContain("INSERT INTO item_category_keywords");
    expect(keyword[0]).toContain("ON CONFLICT DO NOTHING");
    expect(keyword[1]).toContain("DELETE FROM item_category_keywords");
    expect(stmts.some((s) => s.startsWith("UPDATE item_category_keywords"))).toBe(false);
  });

  it("moves employee ownership by copy-then-delete too", () => {
    const stmts = categoryDedupeSql("item_categories", CATEGORY_REFERENCES.item, groups);
    const employee = stmts.filter((s) => s.includes("employee_categories"));
    expect(employee).toHaveLength(2);
    expect(employee[0]).toContain("INSERT INTO employee_categories");
    expect(employee[1]).toContain("DELETE FROM employee_categories");
  });

  it("emits nothing for an empty plan, so a clean tree costs nothing at boot", () => {
    expect(categoryDedupeSql("item_categories", CATEGORY_REFERENCES.item, [])).toEqual([]);
  });
});
