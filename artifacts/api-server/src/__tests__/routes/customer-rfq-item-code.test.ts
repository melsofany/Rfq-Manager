import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

// ── Auth: the route's own gate is exercised separately; here every request is
// an employee with the item-catalogue permission (the permission gate itself is
// covered by shared/permissions tests + the page-guard setup).
vi.mock("../../middlewares/auth", () => ({
  requireAuth: (_req: any, _res: any, next: any) => next(),
}));

// ── Chainable + thenable DB mock ─────────────────────────────────────────────
function chainable<T>(value: T, extra: Record<string, any> = {}): any {
  const obj: any = {
    then: (resolve: any) => Promise.resolve(value).then(resolve),
    catch: (reject: any) => Promise.resolve(value).catch(reject),
  };
  for (const [k, v] of Object.entries(extra)) obj[k] = v;
  return obj;
}

const lineTable = { _: "customerRfqItems", id: "id", itemMasterId: "itemMasterId" };
const masterTable = { _: "itemMaster", id: "id", code: "code" };
const unspscTable = { _: "unspsc", code: "code" };
const auditTable = { _: "audit" };

// Per-test fixtures.
let lineRow: any | null = null;
let masterById: Record<number, any> = {};
let normalizedRow: any | null = null;
let candidateRows: any[] = [];
let unspscRow: any | null = null;
let unspscListRows: any[] = [];
let searchRows: any[] = [];
let insertedMasters: any[] = [];
let linkedItemIds: Array<{ id: number; itemMasterId: number }> = [];
let auditInserts: any[] = [];

// What a select on a table returns. Kept explicit so a test states the answer it
// wants instead of relying on call order.
let selectImpl: (table: any) => any[] = () => [];

const dbMock: any = {
  select: vi.fn(() => ({
    from: (table: any) => {
      const result = () => selectImpl(table);
      return {
        where: () =>
          chainable(result(), {
            limit: () => chainable(result()),
            orderBy: () => chainable(result(), { limit: () => chainable(result()) }),
          }),
        orderBy: () => chainable(result(), { limit: () => chainable(result()) }),
        limit: () => chainable(result()),
      };
    },
  })),
  update: vi.fn((table: any) => ({
    set: (vals: any) => ({
      where: (cond: any) => {
        if (table === lineTable) {
          linkedItemIds.push({ id: cond?.val, itemMasterId: vals?.itemMasterId });
        }
        return chainable(undefined);
      },
    }),
  })),
  insert: vi.fn((table: any) => ({
    values: (vals: any) => {
      if (table === auditTable) {
        auditInserts.push(vals);
        return chainable(undefined);
      }
      insertedMasters.push(vals);
      return { returning: () => chainable([{ id: 555 }]) };
    },
  })),
};

vi.mock("@workspace/db", () => ({
  db: dbMock,
  customerRfqItemsTable: lineTable,
  itemMasterTable: masterTable,
  unspscCodeTable: unspscTable,
  auditLogTable: auditTable,
}));

// ── The item-master module is the ONLY code path that allocates a code, so it
// is stubbed here and asserted: the route must call it, never format a code.
const approveItemMaster = vi.fn(async (_id: number, opts: { unspscCode: string }) => ({
  code: `${opts.unspscCode}.0042`,
}));
vi.mock("../../modules/rfq/item-master", () => ({
  approveItemMaster: (id: number, opts: any) => approveItemMaster(id, opts),
  normalizeItemDescription: (d: string | null | undefined) =>
    (d ?? "").trim().toLowerCase() || null,
  searchTerms: () => ["copper", "pipe"],
  searchUnspsc: async () => [{ code: "40182006", title: "Copper tube", score: 7 }],
}));

vi.mock("drizzle-orm", () => ({
  eq: vi.fn((col: any, val: any) => ({ col, val })),
  and: vi.fn((...a: any[]) => a),
  or: vi.fn((...a: any[]) => a),
  ilike: vi.fn((col: any, val: any) => ({ col, val })),
  sql: Object.assign(
    vi.fn(() => ({})),
    { raw: vi.fn() },
  ),
}));

let testApp: express.Express;

beforeAll(async () => {
  const { default: itemCodeRouter } = await import("../../modules/customer-rfq/item-code");
  testApp = express();
  testApp.use(express.json());
  testApp.use((req: any, _res: any, next: any) => {
    req.log = { error: () => {}, warn: () => {}, info: () => {}, debug: () => {} };
    req.session = { employeeId: 7, role: "admin" };
    next();
  });
  testApp.use("/api", itemCodeRouter);
  testApp.use((err: any, _req: any, res: any, _next: any) => {
    res.status(500).json({ error: err?.message ?? String(err) });
  });
});

beforeEach(() => {
  vi.clearAllMocks();
  lineRow = {
    id: 23791,
    customerRfqId: 5916,
    description: "لفة مواسير نحاس جنوب افريقي 3/8",
    partNo: null,
    lineItem: "1",
    uom: "pc",
    qty: "4.0000",
    categoryId: 7070,
    itemMasterId: null,
  };
  masterById = {};
  normalizedRow = null;
  candidateRows = [];
  unspscRow = { code: "40182006" };
  unspscListRows = [{ code: "40182006", title: "Copper tube", classTitle: "Pipe" }];
  searchRows = [];
  insertedMasters = [];
  linkedItemIds = [];
  auditInserts = [];
  selectImpl = (table) => {
    if (table === lineTable) return lineRow ? [lineRow] : [];
    if (table === unspscTable) return unspscRow ? [unspscRow] : [];
    return [];
  };
});

describe("GET /customer-rfq/items/:itemId/item-code", () => {
  it("returns the line, the linked item and the two candidate lists", async () => {
    lineRow = { ...lineRow, itemMasterId: 812 };
    masterById = { 812: { id: 812, code: "40182006.0003", status: "active" } };
    selectImpl = (table) => {
      if (table === lineTable) return [lineRow];
      if (table === masterTable) return [masterById[812]];
      return [];
    };
    const res = await request(testApp).get("/api/customer-rfq/items/23791/item-code");
    expect(res.status).toBe(200);
    expect(res.body.line.id).toBe(23791);
    expect(res.body.linked.code).toBe("40182006.0003");
    // The UNSPSC suggestion list is what the "new code" tab offers.
    expect(res.body.unspsc[0].code).toBe("40182006");
  });

  it("404s for a line that does not exist", async () => {
    lineRow = null;
    const res = await request(testApp).get("/api/customer-rfq/items/999/item-code");
    expect(res.status).toBe(404);
  });
});

describe("PATCH /customer-rfq/items/:itemId/item-code", () => {
  it("links an ACTIVE item and reports its code", async () => {
    selectImpl = (table) => {
      if (table === lineTable) return [lineRow];
      if (table === masterTable) {
        return [{ id: 812, code: "40182006.0003", status: "active", displayDescription: "TUBE" }];
      }
      return [];
    };
    const res = await request(testApp)
      .patch("/api/customer-rfq/items/23791/item-code")
      .send({ itemMasterId: 812 });
    expect(res.status).toBe(200);
    expect(res.body.itemCode).toBe("40182006.0003");
    expect(res.body.created).toBe(false);
    expect(linkedItemIds).toEqual([{ id: 23791, itemMasterId: 812 }]);
    // The write is audited.
    expect(auditInserts[0].action).toBe("customer_rfq.item_code_linked");
    // No code is allocated on a link.
    expect(approveItemMaster).not.toHaveBeenCalled();
  });

  it("refuses to link an item that has no code yet (409)", async () => {
    selectImpl = (table) => {
      if (table === lineTable) return [lineRow];
      if (table === masterTable) {
        return [{ id: 900, code: null, status: "pending", displayDescription: "X" }];
      }
      return [];
    };
    const res = await request(testApp)
      .patch("/api/customer-rfq/items/23791/item-code")
      .send({ itemMasterId: 900 });
    expect(res.status).toBe(409);
    expect(linkedItemIds).toEqual([]);
  });

  it("rejects a UNSPSC code that is not in the codeset (400)", async () => {
    unspscRow = null;
    const res = await request(testApp)
      .patch("/api/customer-rfq/items/23791/item-code")
      .send({ unspscCode: "99999999", newItem: true });
    expect(res.status).toBe(400);
    expect(approveItemMaster).not.toHaveBeenCalled();
  });

  it("creates the item, allocates its code through approveItemMaster and links it", async () => {
    normalizedRow = null;
    selectImpl = (table) => {
      if (table === lineTable) return [lineRow];
      if (table === unspscTable) return [{ code: "40182006" }];
      if (table === masterTable) return normalizedRow ? [normalizedRow] : [];
      return [];
    };
    const res = await request(testApp)
      .patch("/api/customer-rfq/items/23791/item-code")
      .send({ unspscCode: "40182006", newItem: true });
    expect(res.status).toBe(200);
    // The code comes from the approval path, never from this route.
    expect(approveItemMaster).toHaveBeenCalledWith(555, {
      unspscCode: "40182006",
      approvedBy: 7,
    });
    expect(res.body.itemCode).toBe("40182006.0042");
    expect(res.body.created).toBe(true);
    expect(insertedMasters[0].status).toBe("pending");
    expect(insertedMasters[0].displayDescription).toBe(lineRow!.description);
    expect(linkedItemIds).toEqual([{ id: 23791, itemMasterId: 555 }]);
    expect(auditInserts[0].action).toBe("customer_rfq.item_code_created");
  });

  it("approves the line's existing pending row instead of inserting a second one", async () => {
    normalizedRow = { id: 321, status: "pending", code: null };
    selectImpl = (table) => {
      if (table === lineTable) return [lineRow];
      if (table === unspscTable) return [{ code: "40182006" }];
      if (table === masterTable) return [normalizedRow];
      return [];
    };
    const res = await request(testApp)
      .patch("/api/customer-rfq/items/23791/item-code")
      .send({ unspscCode: "40182006", newItem: true });
    expect(res.status).toBe(200);
    expect(insertedMasters).toEqual([]);
    expect(approveItemMaster).toHaveBeenCalledWith(321, {
      unspscCode: "40182006",
      approvedBy: 7,
    });
    expect(res.body.created).toBe(false);
  });

  it("refuses to mint a second code for a description that already owns one (409)", async () => {
    normalizedRow = { id: 812, status: "active", code: "40182006.0003" };
    selectImpl = (table) => {
      if (table === lineTable) return [lineRow];
      if (table === unspscTable) return [{ code: "40182006" }];
      if (table === masterTable) return [normalizedRow];
      return [];
    };
    const res = await request(testApp)
      .patch("/api/customer-rfq/items/23791/item-code")
      .send({ unspscCode: "40182006", newItem: true });
    expect(res.status).toBe(409);
    expect(approveItemMaster).not.toHaveBeenCalled();
  });
});
