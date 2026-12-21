import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

// ── Mock auth ───────────────────────────────────────────────────────────────
vi.mock("../../middlewares/auth", () => ({
  requireAuth: (_req: any, _res: any, next: any) => next(),
  requireRole:
    (...roles: string[]) =>
    (req: any, res: any, next: any) => {
      if (!roles.includes(req.session?.role ?? "")) {
        res.status(403).json({ error: "Forbidden" });
        return;
      }
      next();
    },
}));

vi.mock("drizzle-orm", () => ({
  eq: (left: any, right: any) => ({ __op: "eq", left, right }),
  and: (...args: any[]) => ({ __op: "and", args }),
  asc: (col: any) => ({ __op: "asc", col }),
  inArray: (left: any, right: any) => ({ __op: "inArray", left, right }),
  sql: Object.assign((strings: any, ...values: any[]) => ({ __op: "sql", strings, values }), {
    raw: (s: string) => ({ __op: "sql.raw", s }),
  }),
}));

function chainable(value: any, methods: Record<string, any> = {}): any {
  const obj: any = { then: (resolve: any) => Promise.resolve(value).then(resolve) };
  for (const [k, fn] of Object.entries(methods)) obj[k] = fn;
  return obj;
}

const itemCategoriesTable = { _: "itemCategories", id: "id", name: "name", isActive: "isActive" };
const employeeCategoriesTable = {
  _: "employeeCategories",
  categoryId: "categoryId",
  employeeId: "employeeId",
  isPrimary: "isPrimary",
};
const employeesTable = { _: "employees", id: "id", name: "name" };
const auditTable = { _: "audit" };
const itemCategoryKeywordsTable = {
  _: "itemCategoryKeywords",
  id: "id",
  categoryId: "categoryId",
  keyword: "keyword",
  weight: "weight",
  language: "language",
  enabled: "enabled",
};
const itemCategoryAliasesTable = {
  _: "itemCategoryAliases",
  categoryId: "categoryId",
  alias: "alias",
};
const supplierCategoriesTable = {
  _: "supplierCategories",
  id: "id",
  name: "name",
};
const supplierItemCategoryLinksTable = {
  _: "supplierItemCategoryLinks",
  supplierId: "supplierId",
  categoryId: "categoryId",
};

let existingCategoryRows: any[];
let validationRows: any[];
let listRows: any[];
let ownerRows: any[];
let createdRow: any;
let updatedRow: any | null;
let employeeCatRows: any[];
let keywordRows: any[];
/** supplier_item_category_links rows: the supplier-count badge on the picker. */
let supplierLinkRows: any[];
let keywordCreatedRow: any;
let keywordUpdatedRow: any | null;

const auditInserts: any[] = [];
const ownerReplaces: any[] = [];
const employeeCatReplaces: any[] = [];
const keywordDeletes: any[] = [];
/** Mirrors onto `supplier_categories` recorded so the equality can be asserted. */
const supplierMirrorInserts: any[] = [];
const supplierMirrorDeletes: any[] = [];
/** The `where` condition passed to the LIST query, so the filter is verifiable. */
const listWhereConds: any[] = [];

const dbMock: any = {
  select: vi.fn((_arg?: any) => ({
    from: vi.fn((table: any) => {
      if (table === itemCategoriesTable) {
        // Three call sites share this table:
        //  • {id}   + limit  → duplicate-name probe / ownable-kind probe
        //  • {id, kind}      → validation / functional-kind lookup
        //  • {}     + orderBy→ list
        const arg = _arg && typeof _arg === "object" ? _arg : null;
        const hasKind = arg && "kind" in arg;
        const isIdProbe = arg && "id" in arg;
        const rows = hasKind ? validationRows : isIdProbe ? existingCategoryRows : listRows;
        return chainable(rows, {
          where: vi.fn((cond: any) => {
            // The list query is the one that does NOT chain .limit(); recording
            // its condition lets a test prove the trade-category filter exists.
            if (!isIdProbe && !hasKind) listWhereConds.push(cond);
            return chainable(rows, {
              limit: vi.fn(() => chainable(rows)),
              orderBy: vi.fn(() => chainable(rows)),
            });
          }),
          orderBy: vi.fn(() => chainable(rows)),
        });
      }
      if (table === itemCategoryAliasesTable) {
        return chainable([], {
          where: vi.fn(() => chainable([], { orderBy: vi.fn(() => chainable([])) })),
        });
      }
      if (table === employeeCategoriesTable) {
        return chainable(ownerRows, {
          innerJoin: vi.fn(() =>
            chainable(ownerRows, { where: vi.fn(() => chainable(ownerRows)) }),
          ),
          where: vi.fn(() => chainable(employeeCatRows)),
        });
      }
      if (table === supplierItemCategoryLinksTable) {
        // Only the supplier-count aggregate reads this table: select → from → groupBy.
        return chainable(supplierLinkRows, {
          groupBy: vi.fn(() => chainable(supplierLinkRows)),
        });
      }
      if (table === itemCategoryKeywordsTable) {
        return chainable(keywordRows, {
          where: vi.fn(() =>
            chainable(keywordRows, { orderBy: vi.fn(() => chainable(keywordRows)) }),
          ),
        });
      }
      return chainable([], { where: vi.fn(() => chainable([])) });
    }),
  })),
  insert: vi.fn((table: any) => ({
    values: vi.fn((vals: any) => {
      if (table === supplierCategoriesTable) {
        supplierMirrorInserts.push(vals);
        return { onConflictDoNothing: vi.fn(() => chainable(undefined)) };
      }
      if (table === itemCategoriesTable) {
        return { returning: vi.fn(() => chainable([{ ...createdRow, ...vals }])) };
      }
      if (table === itemCategoryKeywordsTable) {
        return { returning: vi.fn(() => chainable([{ ...keywordCreatedRow, ...vals }])) };
      }
      if (table === auditTable) {
        auditInserts.push(vals);
        return chainable(undefined);
      }
      if (table === employeeCategoriesTable) {
        return chainable(undefined);
      }
      return chainable(undefined);
    }),
  })),
  update: vi.fn((table: any) => ({
    set: vi.fn(() => ({
      where: vi.fn(() => ({
        returning: vi.fn(() =>
          chainable(
            table === itemCategoryKeywordsTable
              ? keywordUpdatedRow
                ? [keywordUpdatedRow]
                : []
              : updatedRow
                ? [updatedRow]
                : [],
          ),
        ),
      })),
    })),
  })),
  delete: vi.fn((table: any) => ({
    where: vi.fn((cond: any) => {
      if (table === employeeCategoriesTable) ownerReplaces.push(cond);
      if (table === itemCategoryKeywordsTable) keywordDeletes.push(cond);
      if (table === supplierCategoriesTable) supplierMirrorDeletes.push(cond);
      return chainable(undefined);
    }),
  })),
  execute: vi.fn(async () => ({ rows: [] })),
  transaction: vi.fn(async (fn: any) => fn(dbMock)),
};

vi.mock("@workspace/db", () => ({
  db: dbMock,
  itemCategoriesTable,
  itemCategoryAliasesTable,
  employeeCategoriesTable,
  employeesTable,
  auditLogTable: auditTable,
  itemCategoryKeywordsTable,
  supplierCategoriesTable,
  supplierItemCategoryLinksTable,
}));

let testApp: express.Express;
const sessionState: { employeeId: number; role?: string } = { employeeId: 1, role: "admin" };

beforeAll(async () => {
  const { default: router } = await import("../../modules/rfq/item-categories");
  testApp = express();
  testApp.use(express.json());
  testApp.use((req: any, _res: any, next: any) => {
    req.log = { error: () => {}, warn: () => {}, info: () => {}, debug: () => {} };
    req.session = sessionState;
    next();
  });
  testApp.use("/api", router);
});

beforeEach(() => {
  vi.clearAllMocks();
  auditInserts.length = 0;
  ownerReplaces.length = 0;
  employeeCatReplaces.length = 0;
  supplierMirrorInserts.length = 0;
  supplierMirrorDeletes.length = 0;
  existingCategoryRows = [];
  validationRows = [
    { id: 1, kind: "functional" },
    { id: 3, kind: "functional" },
  ];
  listRows = [{ id: 1, name: "كهرباء", code: "electrical", isActive: true, sortOrder: 30 }];
  ownerRows = [];
  employeeCatRows = [];
  createdRow = { id: 9, name: "كهرباء", code: null, isActive: true, sortOrder: 0 };
  updatedRow = { id: 1, name: "كهرباء محدثة", code: "electrical", isActive: true, sortOrder: 30 };
  keywordRows = [];
  supplierLinkRows = [];
  keywordCreatedRow = {
    id: 50,
    categoryId: 1,
    keyword: "cable",
    weight: 0,
    language: null,
    enabled: true,
  };
  keywordUpdatedRow = {
    id: 50,
    categoryId: 1,
    keyword: "cable",
    weight: 0,
    language: null,
    enabled: false,
  };
  keywordDeletes.length = 0;
  listWhereConds.length = 0;
  sessionState.role = "admin";
});

describe("item categories CRUD", () => {
  it("lists categories", async () => {
    const res = await request(testApp).get("/api/item-categories");
    expect(res.status).toBe(200);
    expect(res.body[0].name).toBe("كهرباء");
  });

  it("reports each category's supplier count, rolled up from its children", async () => {
    listRows = [
      { id: 1, name: "كهرباء", code: "electrical", isActive: true, sortOrder: 30, parentId: null },
      { id: 2, name: "كابلات", code: null, isActive: true, sortOrder: 31, parentId: 1 },
      { id: 3, name: "عدد", code: null, isActive: true, sortOrder: 32, parentId: null },
    ];
    supplierLinkRows = [
      { categoryId: 2, suppliers: 4 },
      { categoryId: 1, suppliers: 1 },
    ];
    const res = await request(testApp).get("/api/item-categories");
    expect(res.status).toBe(200);
    const byName = Object.fromEntries(res.body.map((c: any) => [c.name, c.supplierCount]));
    expect(byName["كابلات"]).toBe(4);
    // parent = its own 1 + the child's 4, so the domain shows the whole subtree
    expect(byName["كهرباء"]).toBe(5);
    expect(byName["عدد"]).toBe(0);
  });

  it("returns ONLY active functional domains — subcategories are hidden", async () => {
    // The operator's rule: this list must match /suppliers exactly («ألا تزيد أو
    // تنقص»). A subcategory refines a domain and inherits its owner, so it must
    // not appear as a trade category; an inactive row is retired. The filter is
    // asserted on the BUILT QUERY, because the mock returns rows directly and
    // would otherwise pass with the `where` deleted.
    const res = await request(testApp).get("/api/item-categories");
    expect(res.status).toBe(200);

    expect(listWhereConds.length).toBeGreaterThan(0);
    const cond = listWhereConds[0];
    // `and(eq(isActive, true), sql\`coalesce(kind,'functional') = 'functional'\`)`
    const rendered = JSON.stringify(cond);
    expect(rendered).toContain('"isActive"');
    expect(rendered).toContain("functional");
    // Both guards must be present: the active flag AND the functional kind.
    expect(cond.__op).toBe("and");
    expect(cond.args.length).toBe(2);
  });

  it("creates a category (admin)", async () => {
    const res = await request(testApp).post("/api/item-categories").send({ name: "كهرباء" });
    expect(res.status).toBe(201);
    expect(res.body.name).toBe("كهرباء");
    expect(auditInserts).toHaveLength(1);
  });

  it("rejects a duplicate category name with 409", async () => {
    existingCategoryRows = [{ id: 3, name: "كهرباء" }];
    const res = await request(testApp).post("/api/item-categories").send({ name: "كهرباء" });
    expect(res.status).toBe(409);
  });

  it("rejects a spelling or spacing variant of an existing name with 409", async () => {
    existingCategoryRows = [{ id: 3, name: "أدوات تنظيف" }];
    const res = await request(testApp)
      .post("/api/item-categories")
      .send({ name: "  ادوات  تنظيف " });
    expect(res.status).toBe(409);
  });

  it("rejects an empty name with 400", async () => {
    const res = await request(testApp).post("/api/item-categories").send({ name: "  " });
    expect(res.status).toBe(400);
  });

  it("lets purchasing (items edit permission) create a category", async () => {
    sessionState.role = "purchasing";
    const res = await request(testApp).post("/api/item-categories").send({ name: "جديد" });
    expect(res.status).not.toBe(403);
  });

  // Responsibility is assigned per EMPLOYEE on /employees now. The per-category
  // writer is LOCKED for every role and points at that one screen, so no second
  // surface can put an employee on a category.
  it("refuses the per-category owners write for a manager and points at /employees", async () => {
    sessionState.role = "manager";
    const res = await request(testApp)
      .put("/api/item-categories/1/owners")
      .send({ owners: [{ employeeId: 10, isPrimary: true }] });
    expect(res.status).toBe(403);
    expect(res.body.error).toContain("/employees");
  });

  it("refuses the per-category owners write for purchasing as well", async () => {
    sessionState.role = "purchasing";
    const res = await request(testApp)
      .put("/api/item-categories/1/owners")
      .send({ owners: [{ employeeId: 10, isPrimary: true }] });
    expect(res.status).toBe(403);
  });

  it("writes no owner row and no audit when the per-category write is refused", async () => {
    const res = await request(testApp)
      .put("/api/item-categories/1/owners")
      .send({ owners: [{ employeeId: 10, isPrimary: true }, { employeeId: 11 }] });
    expect(res.status).toBe(403);
    expect(auditInserts.some((a) => a.action === "item_category.owners_updated")).toBe(false);
  });

  it("allows a MANAGER to set an employee's categories", async () => {
    sessionState.role = "manager";
    const res = await request(testApp)
      .put("/api/employees/7/categories")
      .send({ categories: [{ categoryId: 1, isPrimary: true }] });
    expect(res.status).toBe(200);
    expect(res.body.count).toBe(1);
  });

  it("still refuses a two-primary payload — the lock answers before validation", async () => {
    const res = await request(testApp)
      .put("/api/item-categories/1/owners")
      .send({
        owners: [
          { employeeId: 10, isPrimary: true },
          { employeeId: 11, isPrimary: true },
        ],
      });
    expect(res.status).toBe(403);
  });

  it("leaves the employee-categories path as the one that audits", async () => {
    const res = await request(testApp)
      .put("/api/employees/7/categories")
      .send({ categories: [{ categoryId: 1, isPrimary: true }] });
    expect(res.status).toBe(200);
    expect(auditInserts.some((a) => a.action === "employee.categories_updated")).toBe(true);
  });

  it("renaming a category also rewrites the free-text suppliers.category", async () => {
    // `suppliers.category` stores category NAMES as free text (not an FK). A
    // rename here must rewrite it too, or the supplier list (which filters on
    // the NAME) finds no supplier under the new name while every supplier still
    // shows the old one — the exact «ELEC → كهرباء» report.
    existingCategoryRows = [{ id: 1, name: "كهرباء" }];
    updatedRow = { id: 1, name: "كهرباء محدثة", code: "electrical", isActive: true, sortOrder: 30 };
    const res = await request(testApp)
      .patch("/api/item-categories/1")
      .send({ name: "كهرباء محدثة" });
    expect(res.status).toBe(200);
    const supplierRewrite = (dbMock.execute as any).mock.calls.find((c: any[]) =>
      JSON.stringify(c[0]).includes("UPDATE suppliers"),
    );
    expect(supplierRewrite, "suppliers.category rewrite must run on a rename").toBeDefined();
  });

  it("replaces an employee's categories", async () => {
    const res = await request(testApp)
      .put("/api/employees/7/categories")
      .send({ categories: [{ categoryId: 1 }, { categoryId: 3, isPrimary: true }] });
    expect(res.status).toBe(200);
    expect(res.body.count).toBe(2);
    expect(auditInserts.some((a) => a.action === "employee.categories_updated")).toBe(true);
  });

  // «الإسناد على العيلة والفرع يتبع»: a branch never carries its own owner, so a
  // payload built by the old picker (which offered branch checkboxes) must be
  // refused with a message that names the rule — not a 500 and not silence.
  it("refuses a branch (subcategory) and keeps the save rejected, not silent", async () => {
    validationRows = [
      { id: 1, kind: "functional" },
      { id: 3, kind: "subcategory" },
    ];
    const res = await request(testApp)
      .put("/api/employees/7/categories")
      .send({ categories: [{ categoryId: 1 }, { categoryId: 3 }] });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain("العيلة");
    expect(auditInserts.some((a) => a.action === "employee.categories_updated")).toBe(false);
  });

  it("returns every employee's categories in ONE request (bulk, no N+1)", async () => {
    ownerRows = [
      { employeeId: 7, categoryId: 1, isPrimary: true, name: "كهرباء" },
      { employeeId: 7, categoryId: 3, isPrimary: false, name: "مقاومة حريق" },
      { employeeId: 8, categoryId: 2, isPrimary: true, name: "قطع غيار" },
    ];
    const res = await request(testApp).get("/api/employees/categories");
    expect(res.status).toBe(200);
    expect(res.body[7]).toHaveLength(2);
    expect(res.body[7][0]).toMatchObject({ categoryId: 1, name: "كهرباء", isPrimary: true });
    expect(res.body[8]).toHaveLength(1);
  });

  // ── one primary per category: both write paths + the DB index ──────────────
  it("rejects two primary owners via the EMPLOYEE path with 400", async () => {
    const res = await request(testApp)
      .put("/api/employees/7/categories")
      .send({
        categories: [
          { categoryId: 1, isPrimary: true },
          { categoryId: 3, isPrimary: true },
        ],
      });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain("أساسي");
  });

  it("maps a DB one-primary unique violation to 400 (employee path)", async () => {
    // Simulates the cross-employee case the payload check cannot see: another
    // employee already owns this category as primary, so the partial unique
    // index rejects the insert. The route must translate 23505 → 400, not 500.
    const err: any = new Error("duplicate key value violates unique constraint");
    err.code = "23505";
    err.constraint = "employee_categories_one_primary_uq";
    dbMock.transaction.mockImplementationOnce(async () => {
      throw err;
    });
    const res = await request(testApp)
      .put("/api/employees/7/categories")
      .send({ categories: [{ categoryId: 1, isPrimary: true }] });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain("أساسي");
  });

  it("maps a DB one-primary unique violation to 400 (employee categories path)", async () => {
    const err: any = new Error("duplicate key value violates unique constraint");
    err.code = "23505";
    err.constraint = "employee_categories_one_primary_uq";
    dbMock.transaction.mockImplementationOnce(async () => {
      throw err;
    });
    const res = await request(testApp)
      .put("/api/employees/7/categories")
      .send({ categories: [{ categoryId: 1, isPrimary: true }] });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain("أساسي");
  });
});

describe("the two category lists stay equal WITHOUT a deploy", () => {
  // `init-db.ts` reconciles the catalogues at STARTUP, but a category the
  // operator adds in between would sit on one side only until the next release —
  // the «تنقص» they forbade. These assert the live mirror on the create path.

  it("mirrors a new FUNCTIONAL domain onto supplier_categories", async () => {
    existingCategoryRows = [];
    createdRow = { id: 9, name: "تصنيف جديد", code: null, isActive: true, sortOrder: 0 };
    const res = await request(testApp)
      .post("/api/item-categories")
      .send({ name: "تصنيف جديد", kind: "functional" });
    expect(res.status).toBe(201);
    expect(supplierMirrorInserts).toHaveLength(1);
    expect(supplierMirrorInserts[0]).toMatchObject({ name: "تصنيف جديد" });
  });

  it("does NOT mirror a subcategory — it is not a trade category", async () => {
    existingCategoryRows = [];
    createdRow = { id: 9, name: "قواطع فرعية", code: null, isActive: true, sortOrder: 0 };
    const res = await request(testApp)
      .post("/api/item-categories")
      .send({ name: "قواطع فرعية", kind: "subcategory", parentId: 3 });
    expect(res.status).toBe(201);
    expect(supplierMirrorInserts).toHaveLength(0);
  });

  it("removes the supplier row when a category stops being a trade category", async () => {
    updatedRow = { id: 1, name: "كهرباء", code: "electrical", isActive: false, sortOrder: 30 };
    const res = await request(testApp).patch("/api/item-categories/1").send({ isActive: false });
    expect(res.status).toBe(200);
    expect(supplierMirrorDeletes).toHaveLength(1);
    // A supplier link means a real trade: the delete must be guarded by it.
    expect(JSON.stringify(supplierMirrorDeletes[0])).toContain("supplier_category_links");
  });

  it("registers the supplier row when a category becomes a trade category", async () => {
    updatedRow = { id: 1, name: "إضاءة", code: null, isActive: true, sortOrder: 30 };
    const res = await request(testApp).patch("/api/item-categories/1").send({ kind: "functional" });
    expect(res.status).toBe(200);
    expect(supplierMirrorInserts).toHaveLength(1);
    expect(supplierMirrorInserts[0]).toMatchObject({ name: "إضاءة" });
  });
});

describe("item category keywords (admin-managed vocabulary)", () => {
  it("lists keywords for a category", async () => {
    keywordRows = [
      { id: 1, categoryId: 3, keyword: "cable", weight: 0, language: "en", enabled: true },
    ];
    const res = await request(testApp).get("/api/item-categories/3/keywords");
    expect(res.status).toBe(200);
    expect(res.body[0].keyword).toBe("cable");
  });

  it("creates a keyword (admin)", async () => {
    const res = await request(testApp)
      .post("/api/item-categories/1/keywords")
      .send({ keyword: "cable", weight: 5, language: "en" });
    expect(res.status).toBe(201);
    expect(res.body.keyword).toBe("cable");
    expect(auditInserts).toHaveLength(1);
  });

  it("rejects an empty keyword with 400", async () => {
    const res = await request(testApp)
      .post("/api/item-categories/1/keywords")
      .send({ keyword: "   " });
    expect(res.status).toBe(400);
  });

  it("maps a duplicate keyword (unique violation) to 409", async () => {
    dbMock.insert.mockImplementationOnce(() => ({
      values: () => {
        const err: any = new Error("duplicate key value violates unique constraint");
        err.code = "23505";
        err.constraint = "item_category_keywords_category_keyword_uq";
        throw err;
      },
    }));
    const res = await request(testApp)
      .post("/api/item-categories/1/keywords")
      .send({ keyword: "cable" });
    expect(res.status).toBe(409);
    expect(res.body.error).toContain("موجودة");
  });

  it("toggles a keyword off without deleting it (PATCH enabled=false)", async () => {
    const res = await request(testApp)
      .patch("/api/item-categories/1/keywords/50")
      .send({ enabled: false });
    expect(res.status).toBe(200);
    expect(res.body.enabled).toBe(false);
  });

  it("deletes a keyword", async () => {
    const res = await request(testApp).delete("/api/item-categories/1/keywords/50");
    expect(res.status).toBe(200);
    expect(keywordDeletes).toHaveLength(1);
  });

  it("lets purchasing (items edit permission) manage keywords", async () => {
    sessionState.role = "purchasing";
    const res = await request(testApp)
      .post("/api/item-categories/1/keywords")
      .send({ keyword: "x" });
    expect(res.status).not.toBe(403);
  });
});
