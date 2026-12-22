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

// ── Chainable + thenable DB mock ─────────────────────────────────────────────
// An object that is BOTH awaitable (`.then`) and exposes chain methods. Each
// chain method returns a chainable of `value`.
function chainable(value: any, methods: Record<string, any> = {}): any {
  const obj: any = { then: (resolve: any) => Promise.resolve(value).then(resolve) };
  for (const [k, fn] of Object.entries(methods)) obj[k] = fn;
  // The list route chains .limit(...).offset(...); every chainable supports it so
  // a branch that only models .limit() still resolves the paged query.
  if (!obj.offset) obj.offset = vi.fn(() => chainable(value, methods));
  return obj;
}

// drizzle-orm operators, reduced to inspectable sentinels. `eq` keeps both
// operands so a test can tell WHICH row a `.where(eq(table.id, X))` targeted.
const eqCalls: Array<{ left: any; right: any }> = [];
vi.mock("drizzle-orm", () => ({
  eq: (left: any, right: any) => {
    eqCalls.push({ left, right });
    return { __op: "eq", left, right };
  },
  and: (...args: any[]) => ({ __op: "and", args }),
  or: (...args: any[]) => ({ __op: "or", args }),
  ilike: (col: any, value: any) => ({ __op: "ilike", col, value }),
  inArray: (left: any, right: any) => ({ __op: "inArray", left, right }),
  desc: (col: any) => ({ __op: "desc", col }),
  asc: (col: any) => ({ __op: "asc", col }),
  ne: (left: any, right: any) => ({ __op: "ne", left, right }),
  isNotNull: (col: any) => ({ __op: "isNotNull", col }),
  isNull: (col: any) => ({ __op: "isNull", col }),
  count: () => ({ __op: "count" }),
  sql: Object.assign((strings: any, ...values: any[]) => ({ __op: "sql", strings, values }), {
    raw: (s: string) => ({ __op: "sql.raw", s }),
  }),
}));

// Tables referenced by .from() / eq() / .references() — truthy markers.
const poTable = {
  _: "customerPos",
  createdAt: "createdAt",
  id: "id",
  internalPoNo: "internalPoNo",
};
const poItemsTable = { _: "customerPoItems", customerPoId: "customerPoId", id: "id" };
const rfqsTable = { _: "customerRfqs", customerName: "customerName", createdAt: "createdAt" };
const employeesTbl = { _: "employees", id: "id", name: "name" };
const auditTable = { _: "audit" };
// Supplier-PO tables used by the derived fulfillment status (po_issued check).
const purchaseOrdersTbl = {
  _: "purchaseOrders",
  status: "status",
  sheetPoNo: "sheetPoNo",
  id: "id",
};
const purchaseOrderItemsTbl = {
  _: "purchaseOrderItems",
  poId: "poId",
  customerPoItemId: "customerPoItemId",
  customerPoId: "customerPoId",
};
// Attribution tables (freeze at first customer PO).
const customerRfqItemsTbl = {
  _: "customerRfqItems",
  id: "id",
  attributionFirstPoAt: "attributionFirstPoAt",
  attributionEmployeeId: "attributionEmployeeId",
  attributionEmployeeName: "attributionEmployeeName",
  attributionEvent: "attributionEvent",
  isCancelled: "isCancelled",
  customerRfqId: "customerRfqId",
  customerRfqItemId: "customerRfqItemId",
};
const customerRfqItemAssignmentsTbl = {
  _: "customerRfqItemAssignments",
  customerRfqItemId: "customerRfqItemId",
  employeeId: "employeeId",
  categoryId: "categoryId",
  validFrom: "validFrom",
  validTo: "validTo",
};
// Approved-offer lookup (attribution): offer_items ⋈ offers ⋈ rfq_items.
const offerItemsTbl = {
  _: "offerItems",
  offerId: "offerId",
  rfqItemId: "rfqItemId",
  isApproved: "isApproved",
};
const offersTbl = { _: "offers", id: "id", employeeId: "employeeId" };
const rfqItemsTbl = { _: "rfqItems", id: "id", customerRfqItemId: "customerRfqItemId" };
const tables = {
  customerPosTable: poTable,
  customerPoItemsTable: poItemsTable,
  customerRfqsTable: rfqsTable,
  employeesTable: employeesTbl,
  auditLogTable: auditTable,
  purchaseOrdersTable: purchaseOrdersTbl,
  purchaseOrderItemsTable: purchaseOrderItemsTbl,
  customerRfqItemsTable: customerRfqItemsTbl,
  customerRfqItemAssignmentsTable: customerRfqItemAssignmentsTbl,
  offerItemsTable: offerItemsTbl,
  offersTable: offersTbl,
  rfqItemsTable: rfqItemsTbl,
};

// Per-test state.
let listRows: any[]; // GET /customer-po list rows: { po: {...} }
let listWhereCond: any; // the WHERE the list route built (proves SQL-side filtering)
let countRows: any[]; // item-count aggregate: { customerPoId, cnt }
let countRow: { maxNo: string | null }; // legacy MAX probe (no longer used by numbering)
// What the permanent counter (document_number_sequences) answers next.
let counterValue: number;
let insertedPo: any; // base row returned by insert().returning()
let detailRow: any | null; // the customer PO itself (bare select)
let detailItems: any[]; // customer_po_items for a PO
let employeeRow: { name: string } | null; // POST employee name lookup
let rfqRows: any[]; // resolveRfqNos: select({id,no}).from(rfqs).where() → [{id, no}]
// Dispatched supplier POs (status="sent") — for the po_issued fulfillment check.
let dispatchedPoRows: any[]; // [{ sheetPoNo }]
// Item-level links: dispatched supplier-PO items joined to customer_po_items.
let linkedPoItemRows: any[]; // [{ customerPoId }]
// resolveReceivedRollup: item-level link rows (customer_po_items joined to
// accepted supplier PO items) + supplier-item rows (by poId).
let receivedItemRows: any[]; // [{ customerPoItemId, lineStatus, acceptedQty, customerPoId }]
let supplierItemRows: any[]; // [{ poId, lineItem, lineStatus, acceptedQty }]
let duplicatePoRows: any[]; // uniqueness probe: select({id}).from(poTable).where().limit(1)
// Attribution freeze: the item row read for `attribution_first_po_at`, and the
// open period active at freeze time.
let freezeItemRows: any[]; // [{ firstPoAt }]
let activePeriodRows: any[]; // [{ employeeId, employeeName }]
// Approved-offer attribution: select({employeeId}).from(offer_items).innerJoin(...)
let approvedOfferRows: any[]; // [{ employeeId }]
const attributionUpdates: any[] = []; // customer_rfq_items attribution UPDATE values
// Audit rows written by the route (so a state change can be proven audited).
const auditInserts: any[] = [];
const insertedAuditActions = () => auditInserts.map((v) => v?.action);
// Tracks exact values written to customer_po_items so tests can assert
// links (insert) or updates (update).
const insertedItems: any[] = [];
const updateCalls: any[] = [];
// Row ids targeted by an item UPDATE / DELETE — proves in-place saves.
const updateItemIds: number[] = [];
const deleteItemIds: number[] = [];
// Each item UPDATE paired with the row id it targeted.
const updateItemCalls: Array<{ id: number; vals: any }> = [];

// Mutable session so tests can flip role/state.
const sessionState: { employeeId: number; role?: string } = { employeeId: 1, role: "manager" };

const dbMock: any = {
  select: vi.fn((arg?: any) => ({
    from: vi.fn((table: any) => {
      // generateInternalPoNo: select({maxNo}).from(poTable).where() — awaited directly.
      if (table === poTable && arg && typeof arg === "object" && "maxNo" in arg) {
        return chainable([{ maxNo: countRow.maxNo }], {
          where: vi.fn(() => chainable([{ maxNo: countRow.maxNo }])),
        });
      }
      // uniqueness probe: select({id}).from(poTable).where(and(...)).limit(1)
      if (table === poTable && arg && typeof arg === "object" && "id" in arg) {
        return chainable(duplicatePoRows, {
          where: vi.fn(() =>
            chainable(duplicatePoRows, { limit: vi.fn(() => chainable(duplicatePoRows)) }),
          ),
        });
      }
      // PO list: select({po}).from(poTable).where(...).orderBy().limit() — the
      // list filters + caps in SQL now, so the WHERE→ORDER→LIMIT chain is the
      // one the route actually builds. Bare `.orderBy()` (detail/other callers)
      // still resolves to listRows.
      if (table === poTable) {
        const bare = arg === undefined;
        const wrapped = bare ? (detailRow ? [detailRow] : []) : listRows;
        return chainable(wrapped, {
          orderBy: vi.fn(() => chainable(listRows, { limit: vi.fn(() => chainable(listRows)) })),
          where: vi.fn((cond: any) => {
            listWhereCond = cond;
            return chainable(wrapped, {
              orderBy: vi.fn(() =>
                chainable(listRows, { limit: vi.fn(() => chainable(listRows)) }),
              ),
              limit: vi.fn(() => chainable(wrapped)),
            });
          }),
        });
      }
      // item-count aggregate: select({customerPoId, cnt}).from(poItems).where().groupBy()
      if (table === poItemsTable && arg && typeof arg === "object" && "cnt" in arg) {
        return chainable(countRows, {
          where: vi.fn(() => chainable(countRows, { groupBy: vi.fn(() => chainable(countRows)) })),
          groupBy: vi.fn(() => chainable(countRows)),
        });
      }
      // customerPoItemIdsFor / delivery rollup: select({id | customerPoId, deliveryStatus})
      // .from(poItems).where(inArray(...)) — return detailItems (the per-test items).
      // Also resolveReceivedRollup item-level: select({...}).from(poItems)
      // .innerJoin(purchaseOrderItems, ...).where(inArray(...)) — return receivedItemRows.
      if (table === poItemsTable) {
        return chainable(detailItems, {
          where: vi.fn(() => chainable(detailItems)),
          innerJoin: vi.fn(() =>
            chainable(receivedItemRows, {
              where: vi.fn(() => chainable(receivedItemRows)),
            }),
          ),
        });
      }
      // Item-level po_issued link: select({customerPoId}).from(purchaseOrderItems)
      // .innerJoin(purchaseOrders).innerJoin(customerPoItems).where(and(...))
      // — return linkedPoItemRows (each carries the owning customerPoId).
      // resolveReceivedRollup supplier-items: select({poId,lineItem,...})
      // .from(purchaseOrderItems).where(inArray(poId)) — return supplierItemRows.
      if (table === purchaseOrderItemsTbl) {
        return chainable(linkedPoItemRows, {
          innerJoin: vi.fn(() =>
            chainable(linkedPoItemRows, {
              innerJoin: vi.fn(() =>
                chainable(linkedPoItemRows, { where: vi.fn(() => chainable(linkedPoItemRows)) }),
              ),
              where: vi.fn(() => chainable(linkedPoItemRows)),
            }),
          ),
          where: vi.fn(() => chainable(supplierItemRows)),
        });
      }
      // Header-level po_issued fallback: select({sheetPoNo}).from(purchaseOrders)
      // .where(eq(status,"sent")) — return dispatchedPoRows.
      if (table === purchaseOrdersTbl) {
        return chainable(dispatchedPoRows, {
          where: vi.fn(() => chainable(dispatchedPoRows)),
        });
      }
      // Employee lookup: select({name}) for the name, and the access load's
      // select({id, role, permissions, isActive}) — the role now comes from this
      // row, so the row carries the session's role for the gates.
      if (table === employeesTbl) {
        const base = employeeRow
          ? [{ id: 1, role: sessionState.role, permissions: null, isActive: true, ...employeeRow }]
          : [];
        return chainable(base, {
          where: vi.fn(() => chainable(base, { limit: vi.fn(() => chainable(base)) })),
          limit: vi.fn(() => chainable(base)),
        });
      }
      // Attribution freeze: select({firstPoAt}).from(customerRfqItems).where()
      if (table === customerRfqItemsTbl) {
        return chainable(freezeItemRows, {
          where: vi.fn(() => chainable(freezeItemRows)),
        });
      }
      // Attribution freeze: active period select({employeeId, employeeName})
      // .from(customerRfqItemAssignments).leftJoin(employees).where()
      if (table === customerRfqItemAssignmentsTbl) {
        return chainable(activePeriodRows, {
          leftJoin: vi.fn(() =>
            chainable(activePeriodRows, { where: vi.fn(() => chainable(activePeriodRows)) }),
          ),
          where: vi.fn(() => chainable(activePeriodRows)),
        });
      }
      // Approved-offer attribution: select({employeeId}).from(offer_items)
      // .innerJoin(offers).innerJoin(rfq_items).where().limit(1)
      if (table === offerItemsTbl) {
        return chainable(approvedOfferRows, {
          innerJoin: vi.fn(() =>
            chainable(approvedOfferRows, {
              innerJoin: vi.fn(() =>
                chainable(approvedOfferRows, {
                  where: vi.fn(() =>
                    chainable(approvedOfferRows, {
                      limit: vi.fn(() => chainable(approvedOfferRows)),
                    }),
                  ),
                }),
              ),
            }),
          ),
        });
      }
      // customer-rfqs picker list: select({...}).from(rfqs).orderBy()
      // (also serves resolveRfqNos: select({id,no}).from(rfqs).where(inArray))
      if (table === rfqsTable) {
        // resolveRfqNos passes a select with `no`/`id`; return rfqRows.
        const isRfqNoLookup = arg && typeof arg === "object" && "no" in arg;
        const rows = isRfqNoLookup ? rfqRows : [];
        return chainable(rows, {
          orderBy: vi.fn(() => chainable([])),
          where: vi.fn(() => chainable(rows)),
        });
      }
      return chainable([], {
        where: vi.fn(() => chainable([], { limit: vi.fn(() => chainable([])) })),
        orderBy: vi.fn(() => chainable([])),
      });
    }),
  })),
  insert: vi.fn((table: any) => ({
    values: vi.fn((vals: any) => {
      if (table === poItemsTable) {
        if (Array.isArray(vals)) insertedItems.push(...vals);
        else insertedItems.push(vals);
        return chainable(undefined);
      }
      // audit insert (no returning) — record the action so a test can assert the
      // state change was audited, then resolve.
      if (table === auditTable) {
        auditInserts.push(vals);
        return chainable(undefined);
      }
      // PO insert: reflect values over the default row so tests can assert.
      return { returning: vi.fn(() => chainable([{ ...insertedPo, ...vals }])) };
    }),
  })),
  update: vi.fn((table: any) => ({
    // Reflect updates onto detailRow so the post-update re-select sees new
    // values — but ONLY for PO-header updates (a customer_po_items update,
    // e.g. the cancel-removed-items pass, must not clobber the header row).
    set: vi.fn((vals: any) => {
      updateCalls.push(vals);
      if (table === poTable && vals && typeof vals === "object" && detailRow) {
        detailRow = { ...detailRow, ...vals };
      }
      if (table === customerRfqItemsTbl && vals && typeof vals === "object") {
        attributionUpdates.push(vals);
      }
      return {
        where: vi.fn((cond: any) => {
          // Record which row ids an item update targeted so tests can assert a
          // save UPDATED the stored rows instead of recreating them.
          const ids = cond?.right;
          const list = Array.isArray(ids) ? ids : ids != null ? [ids] : [];
          if (table === poItemsTable) {
            updateItemIds.push(...list);
            updateItemCalls.push(...list.map((id: number) => ({ id, vals })));
          }
          return chainable(undefined);
        }),
      };
    }),
  })),
  delete: vi.fn((table: any) => ({
    where: vi.fn((cond: any) => {
      const ids = cond?.right;
      const list = Array.isArray(ids) ? ids : ids != null ? [ids] : [];
      if (table === poItemsTable) deleteItemIds.push(...list);
      return chainable(undefined);
    }),
  })),
  // POST now runs in a transaction; the tx is the same mock handle.
  transaction: vi.fn(async (fn: any) => fn(dbMock)),
  // `execute` carries the permanent counter's last_value (numbering) and a
  // timestamp for the advisory-lock probes.
  execute: vi.fn(async () => ({
    rows: [{ ts: "2026-01-01T00:00:00.000Z", last_value: counterValue++ }],
  })),
};

vi.mock("@workspace/db", () => ({ ...tables, db: dbMock }));

let testApp: express.Express;

beforeAll(async () => {
  const { default: customerPoRouter } = await import("../../modules/customer-po/index");
  testApp = express();
  testApp.use(express.json());
  testApp.use((req: any, _res: any, next: any) => {
    req.log = { error: () => {}, warn: () => {}, info: () => {}, debug: () => {} };
    req.session = sessionState;
    next();
  });
  testApp.use("/api", customerPoRouter);
});

beforeEach(() => {
  vi.clearAllMocks();
  listRows = [];
  listWhereCond = undefined;
  countRows = [];
  countRow = { maxNo: null };
  counterValue = 497;
  duplicatePoRows = [];
  insertedPo = {
    id: 7,
    internalPoNo: "CPO-2025-000001",
    customerPoNo: "CUST-PO-1",
    customerId: null,
    customerName: null,
    poDate: null,
    buyerName: null,
    employeeId: null,
    employeeName: null,
    notes: null,
    status: "draft",
    createdAt: new Date("2025-01-01"),
    updatedAt: new Date("2025-01-02"),
  };
  detailRow = null;
  detailItems = [];
  employeeRow = { name: "Tester" };
  rfqRows = [];
  dispatchedPoRows = [];
  linkedPoItemRows = [];
  receivedItemRows = [];
  supplierItemRows = [];
  sessionState.role = "manager";
  insertedItems.length = 0;
  updateCalls.length = 0;
  updateItemIds.length = 0;
  updateItemCalls.length = 0;
  deleteItemIds.length = 0;
  eqCalls.length = 0;
  freezeItemRows = [];
  activePeriodRows = [];
  approvedOfferRows = [];
  attributionUpdates.length = 0;
  auditInserts.length = 0;
});

describe("POST /api/customer-po (create)", () => {
  it("creates a PO, auto-generates the internal number, records the employee, and links items to RFQ items", async () => {
    const res = await request(testApp)
      .post("/api/customer-po")
      .send({
        customerPoNo: "PO-100",
        customerId: 5,
        customerName: "Acme",
        poDate: "2025-02-03",
        buyerName: "Buyer One",
        items: [
          {
            customerRfqId: 3,
            customerRfqItemId: 11,
            partNo: "P1",
            lineItem: "A B C",
            description: "  وصف  ",
            uom: "pc",
            qty: 5,
            unitPrice: 12.5,
            deliveryDate: "2025-03-01",
          },
        ],
      });
    expect(res.status).toBe(201);
    expect(res.body.internalPoNo).toMatch(/^CPO-\d{4}-/);
    expect(res.body.customerPoNo).toBe("PO-100");
    expect(res.body.customerId).toBe(5);
    expect(res.body.customerName).toBe("Acme");
    // The entering employee is auto-recorded from the session.
    expect(res.body.employeeName).toBe("Tester");
    expect(res.body.employeeId).toBe(sessionState.employeeId);

    // Inserted item carries the RFQ links and stripped lineItem.
    expect(insertedItems).toHaveLength(1);
    expect(insertedItems[0].customerRfqId).toBe(3);
    expect(insertedItems[0].customerRfqItemId).toBe(11);
    expect(insertedItems[0].lineItem).toBe("ABC");
    expect(insertedItems[0].description).toBe("وصف");
    expect(insertedItems[0].deliveryDate).toBe("2025-03-01");
    expect(insertedItems[0].qty).toBe("5");
    expect(insertedItems[0].unitPrice).toBe("12.5");
  });

  it("returns 400 when customerPoNo is missing", async () => {
    const res = await request(testApp)
      .post("/api/customer-po")
      .send({
        customerName: "Acme",
        items: [{ partNo: "P1", qty: 1 }],
      });
    expect(res.status).toBe(400);
  });

  it("returns 400 when customerName is missing (customer must be selected)", async () => {
    const res = await request(testApp)
      .post("/api/customer-po")
      .send({
        customerPoNo: "PO-X",
        items: [{ partNo: "P1", qty: 1 }],
      });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain("العميل");
  });

  it("returns 400 when no valid items are provided", async () => {
    const res = await request(testApp)
      .post("/api/customer-po")
      .send({
        customerPoNo: "PO-X",
        customerName: "Acme",
        items: [{ partNo: "P1" }], // no qty → filtered out
      });
    expect(res.status).toBe(400);
  });

  it("accepts manual items with no customer RFQ link (customerName from the picker)", async () => {
    const res = await request(testApp)
      .post("/api/customer-po")
      .send({
        customerPoNo: "PO-101",
        customerName: "Walk-in",
        items: [{ description: "Manual item", uom: "pc", qty: 2, unitPrice: 5 }],
      });
    expect(res.status).toBe(201);
    expect(res.body.customerName).toBe("Walk-in");
    expect(insertedItems[0].customerRfqId).toBeNull();
    expect(insertedItems[0].customerRfqItemId).toBeNull();
    expect(insertedItems[0].description).toBe("Manual item");
  });

  it("allows the same customer RFQ item on a second PO (partial shipment — no uniqueness error)", async () => {
    const res = await request(testApp)
      .post("/api/customer-po")
      .send({
        customerPoNo: "PO-102",
        customerName: "Acme",
        items: [{ customerRfqId: 3, customerRfqItemId: 11, partNo: "P1", qty: 2, unitPrice: 10 }],
      });
    expect(res.status).toBe(201);
    // The same item id (11) was persisted — the schema does not enforce uniqueness.
    expect(insertedItems[0].customerRfqItemId).toBe(11);
  });

  it("does NOT freeze attribution at PO creation — the achievement waits for the customer's delivery", async () => {
    freezeItemRows = [{ firstPoAt: null }];
    activePeriodRows = [{ employeeId: 7, employeeName: "Sara" }];
    const res = await request(testApp)
      .post("/api/customer-po")
      .send({
        customerPoNo: "PO-103",
        customerName: "Acme",
        items: [{ customerRfqId: 3, customerRfqItemId: 11, partNo: "P1", qty: 1 }],
      });
    expect(res.status).toBe(201);
    // Credit is decided on delivery (freezeOnDelivery), never on the PO.
    expect(attributionUpdates.find((u) => u.attributionFirstPoAt != null)).toBeUndefined();
  });

  it("falls back to the SENT offer's employee when NO price is approved", async () => {
    freezeItemRows = [{ firstPoAt: null }];
    // An offer exists and carries a sender, but nothing is approved.
    approvedOfferRows = [{ employeeId: 55, isApproved: false, createdAt: new Date("2025-01-02") }];
    activePeriodRows = [{ employeeId: 7, employeeName: "Sara" }];
    const res = await request(testApp)
      .post("/api/customer-po")
      .send({
        customerPoNo: "PO-106",
        customerName: "Acme",
        items: [{ customerRfqId: 3, customerRfqItemId: 11, partNo: "P1", qty: 1 }],
      });
    expect(res.status).toBe(201);
    // Attribution (incl. the sent-price fallback) is decided on delivery, not on the PO.
    expect(attributionUpdates.find((u) => u.attributionFirstPoAt != null)).toBeUndefined();
  });

  it("keeps an ALREADY-frozen item unattributed (a later PO never re-attributes)", async () => {
    freezeItemRows = [{ firstPoAt: "2025-01-01T00:00:00.000Z" }];
    activePeriodRows = [{ employeeId: 99, employeeName: "Late Owner" }];
    const res = await request(testApp)
      .post("/api/customer-po")
      .send({
        customerPoNo: "PO-104",
        customerName: "Acme",
        items: [{ customerRfqId: 3, customerRfqItemId: 11, partNo: "P1", qty: 1 }],
      });
    expect(res.status).toBe(201);
    // No new attribution UPDATE — the original freeze (possibly null) stands.
    expect(attributionUpdates.some((u) => u.attributionFirstPoAt != null)).toBe(false);
  });
});

describe("GET /api/customer-po (list)", () => {
  it("returns the list with item counts and stored customer names", async () => {
    listRows = [
      {
        po: { ...insertedPo, id: 7, customerPoNo: "PO-100", buyerName: "B", customerName: "Acme" },
      },
    ];
    countRows = [{ customerPoId: 7, cnt: 4 }];
    const res = await request(testApp).get("/api/customer-po");
    expect(res.status).toBe(200);
    expect(res.body[0].internalPoNo).toBe("CPO-2025-000001");
    expect(res.body[0].itemCount).toBe(4);
    expect(res.body[0].customerName).toBe("Acme");
    // Derived fulfillment status is always present on the list row.
    expect(res.body[0].fulfillmentStatus).toBeTruthy();
    expect(res.body[0].fulfillmentStatus.stage).toBe("draft");
  });

  it("filters search + status in SQL, not in JS, and caps the page", async () => {
    listRows = [
      { po: { ...insertedPo, customerPoNo: "PO-100", buyerName: "B", customerName: "Acme" } },
    ];
    countRows = [];
    const res = await request(testApp).get("/api/customer-po?search=PO-100&status=sent");
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);

    // The WHERE must carry the search term and the status — the whole point is
    // that the DATABASE filters, not the route's JS. A mock that returns rows
    // directly cannot see this, so the built condition is asserted instead.
    const json = JSON.stringify(listWhereCond);
    expect(json).toContain("PO-100");
    expect(json).toContain("sent");
  });
});

// ── Derived fulfillment status (حالة الطلب) ───────────────────────────────────
// The customer-PO list/detail surface a computed `fulfillmentStatus` that
// advances automatically: draft → sent → po_issued (a supplier PO was
// dispatched) → delivered (partial %) → fulfilled (all items delivered).
describe("Customer PO fulfillment status (derived)", () => {
  it("shows po_issued when a dispatched supplier PO matches the customerPoNo (header fallback)", async () => {
    listRows = [{ po: { ...insertedPo, id: 7, customerPoNo: "CUST-1", status: "sent" } }];
    countRows = [{ customerPoId: 7, cnt: 2 }];
    detailItems = [
      { id: 1, customerPoId: 7, deliveryStatus: "pending" },
      { id: 2, customerPoId: 7, deliveryStatus: "pending" },
    ];
    // A supplier PO with status=sent and sheetPoNo matching the customer PO.
    dispatchedPoRows = [{ sheetPoNo: "CUST-1" }];
    const res = await request(testApp).get("/api/customer-po");
    expect(res.status).toBe(200);
    expect(res.body[0].fulfillmentStatus.stage).toBe("po_issued");
    expect(res.body[0].fulfillmentStatus.poIssued).toBe(true);
  });

  it("shows po_issued when a dispatched supplier PO links via customerPoItemId", async () => {
    listRows = [{ po: { ...insertedPo, id: 7, customerPoNo: "CUST-2", status: "sent" } }];
    countRows = [{ customerPoId: 7, cnt: 1 }];
    detailItems = [{ id: 50, customerPoId: 7, deliveryStatus: "pending" }];
    linkedPoItemRows = [{ customerPoId: 7 }];
    const res = await request(testApp).get("/api/customer-po");
    expect(res.status).toBe(200);
    expect(res.body[0].fulfillmentStatus.stage).toBe("po_issued");
  });

  it("shows delivered with the delivered-items percentage", async () => {
    listRows = [{ po: { ...insertedPo, id: 7, customerPoNo: "CUST-3", status: "sent" } }];
    countRows = [{ customerPoId: 7, cnt: 4 }];
    // 4 items, 2 delivered → 50%.
    detailItems = [
      { id: 1, customerPoId: 7, deliveryStatus: "delivered" },
      { id: 2, customerPoId: 7, deliveryStatus: "delivered" },
      { id: 3, customerPoId: 7, deliveryStatus: "partial" },
      { id: 4, customerPoId: 7, deliveryStatus: "pending" },
    ];
    dispatchedPoRows = [{ sheetPoNo: "CUST-3" }];
    const res = await request(testApp).get("/api/customer-po");
    expect(res.status).toBe(200);
    expect(res.body[0].fulfillmentStatus.stage).toBe("delivered");
    expect(res.body[0].fulfillmentStatus.deliveredItems).toBe(2);
    expect(res.body[0].fulfillmentStatus.totalItems).toBe(4);
    expect(res.body[0].fulfillmentStatus.deliveredPct).toBe(50);
  });

  it("shows fulfilled when every item is delivered", async () => {
    listRows = [{ po: { ...insertedPo, id: 7, customerPoNo: "CUST-4", status: "sent" } }];
    countRows = [{ customerPoId: 7, cnt: 2 }];
    detailItems = [
      { id: 1, customerPoId: 7, deliveryStatus: "delivered" },
      { id: 2, customerPoId: 7, deliveryStatus: "delivered" },
    ];
    dispatchedPoRows = [{ sheetPoNo: "CUST-4" }];
    const res = await request(testApp).get("/api/customer-po");
    expect(res.status).toBe(200);
    expect(res.body[0].fulfillmentStatus.stage).toBe("fulfilled");
    expect(res.body[0].fulfillmentStatus.deliveredPct).toBe(100);
  });

  it("stays at sent when finalized but no supplier PO dispatched and nothing delivered", async () => {
    listRows = [{ po: { ...insertedPo, id: 7, customerPoNo: "CUST-5", status: "sent" } }];
    countRows = [{ customerPoId: 7, cnt: 1 }];
    detailItems = [{ id: 1, customerPoId: 7, deliveryStatus: "pending" }];
    const res = await request(testApp).get("/api/customer-po");
    expect(res.status).toBe(200);
    expect(res.body[0].fulfillmentStatus.stage).toBe("sent");
    expect(res.body[0].fulfillmentStatus.poIssued).toBe(false);
  });

  it("exposes fulfillmentStatus on the detail response too", async () => {
    detailRow = { ...insertedPo, customerPoNo: "CUST-6", status: "sent" };
    detailItems = [
      { id: 1, customerPoId: 7, deliveryStatus: "delivered", createdAt: new Date("2025-01-05") },
      { id: 2, customerPoId: 7, deliveryStatus: "pending", createdAt: new Date("2025-01-05") },
    ];
    dispatchedPoRows = [{ sheetPoNo: "CUST-6" }];
    const res = await request(testApp).get("/api/customer-po/7");
    expect(res.status).toBe(200);
    expect(res.body.fulfillmentStatus.stage).toBe("delivered");
    expect(res.body.fulfillmentStatus.deliveredPct).toBe(50);
  });
});

describe("GET /api/customer-po/:id", () => {
  it("returns 404 when not found", async () => {
    detailRow = null;
    const res = await request(testApp).get("/api/customer-po/999");
    expect(res.status).toBe(404);
  });

  it("returns the PO with formatted items when found", async () => {
    detailRow = { ...insertedPo, customerName: "Acme" };
    detailItems = [
      {
        id: 1,
        customerPoId: 7,
        customerRfqId: 3,
        customerRfqItemId: 11,
        partNo: "P1",
        lineItem: "ABC",
        description: "وصف",
        uom: "pc",
        qty: "3.0000",
        unitPrice: "10.0000",
        deliveryDate: "2025-03-01",
        createdAt: new Date("2025-01-03"),
      },
    ];
    rfqRows = [{ id: 3, no: "25R010001" }];
    const res = await request(testApp).get("/api/customer-po/7");
    expect(res.status).toBe(200);
    expect(res.body.id).toBe(7);
    expect(res.body.customerName).toBe("Acme");
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0].qty).toBe("3");
    expect(res.body.items[0].unitPrice).toBe("10");
    expect(res.body.items[0].total).toBe("30");
    expect(res.body.items[0].deliveryDate).toBe("2025-03-01");
    // The linked customer RFQ number is resolved and exposed per item.
    expect(res.body.items[0].customerRfqId).toBe(3);
    expect(res.body.items[0].customerRfqNo).toBe("25R010001");
  });

  it("exposes customerRfqNo=null for items without an RFQ link", async () => {
    detailRow = { ...insertedPo, customerName: "Acme" };
    detailItems = [
      {
        id: 2,
        customerPoId: 7,
        customerRfqId: null,
        customerRfqItemId: null,
        partNo: "P2",
        lineItem: "XYZ",
        description: "",
        uom: "pc",
        qty: "1.0000",
        unitPrice: "5.0000",
        deliveryDate: null,
        createdAt: new Date("2025-01-04"),
      },
    ];
    const res = await request(testApp).get("/api/customer-po/7");
    expect(res.status).toBe(200);
    expect(res.body.items[0].customerRfqNo).toBeNull();
  });
});

describe("PATCH /api/customer-po/:id", () => {
  it("updates draft fields and replaces items", async () => {
    detailRow = { ...insertedPo };
    detailItems = [];

    const res = await request(testApp)
      .patch("/api/customer-po/7")
      .send({
        customerPoNo: "PO-200",
        customerName: "Acme Updated",
        buyerName: "New Buyer",
        items: [{ customerRfqId: 3, customerRfqItemId: 11, partNo: "P1", qty: 1, unitPrice: 9 }],
      });
    expect(res.status).toBe(200);
    expect(res.body.customerPoNo).toBe("PO-200");
    expect(res.body.customerName).toBe("Acme Updated");
    expect(insertedItems[0].customerRfqItemId).toBe(11);
    expect(insertedItems[0].lineItem).toBeNull(); // lineItem "" → null
  });

  it("finalizes the PO (status → sent) when status:sent is sent", async () => {
    detailRow = { ...insertedPo };
    detailItems = [];
    const res = await request(testApp).patch("/api/customer-po/7").send({ status: "sent" });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("sent");
  });

  it("soft-cancels removed items instead of hard-deleting them (keeps flag data for the sheet view)", async () => {
    detailRow = { ...insertedPo };
    // Two existing RFQ-linked items; the PATCH keeps only item 11 → item 22
    // (id 55) is detached (customerPoId → null) and marked "cancelled".
    detailItems = [
      {
        id: 42,
        customerPoId: 7,
        customerRfqItemId: 11,
        customerRfqId: 3,
        partNo: "P1",
        lineItem: null,
        description: null,
        qty: "1.0000",
        unitPrice: "5.0000",
        createdAt: new Date("2025-01-03"),
        deliveryStatus: "pending",
      },
      {
        id: 55,
        customerPoId: 7,
        customerRfqItemId: 22,
        customerRfqId: 3,
        partNo: "P2",
        lineItem: null,
        description: null,
        qty: "2.0000",
        unitPrice: "7.0000",
        createdAt: new Date("2025-01-04"),
        deliveryStatus: "pending",
      },
    ];
    const res = await request(testApp)
      .patch("/api/customer-po/7")
      .send({
        items: [{ customerRfqId: 3, customerRfqItemId: 11, partNo: "P1", qty: 1, unitPrice: 5 }],
      });
    expect(res.status).toBe(200);
    // The removed item was UPDATED to a cancelled detached row (not hard-deleted):
    // its qty/price wiped, deliveryStatus → "cancelled", but its RFQ link,
    // rejection/highlight history and PO number survive for the items sheet view.
    expect(updateCalls).toContainEqual(
      expect.objectContaining({
        customerPoId: null,
        qty: null,
        unitPrice: null,
        deliveryDate: null,
        deliveryStatus: "cancelled",
      }),
    );
    // The kept item is UPDATED in place (same id 42) — never re-inserted.
    expect(updateItemIds).toContain(42);
    expect(insertedItems).toHaveLength(0);
  });

  it("does not duplicate items across repeated saves (PO 917: 2 lines stay 2)", async () => {
    // Reproduces the live bug: every save of an unchanged 2-line PO added two
    // more rows (2 → 4 → 6 → 8) because the old code only deleted the PO's rows
    // when an item had been removed, then re-inserted a full copy of every item.
    detailRow = { ...insertedPo };
    const makeStored = (id: number, customerRfqItemId: number, partNo: string, qty: string) => ({
      id,
      customerPoId: 7,
      customerRfqItemId,
      customerRfqId: 3,
      partNo,
      lineItem: null,
      description: null,
      qty,
      unitPrice: "5.0000",
      createdAt: new Date("2025-01-03"),
      deliveryStatus: "pending",
    });
    detailItems = [makeStored(42, 11, "P1", "1.0000"), makeStored(55, 22, "P2", "2.0000")];

    // Three consecutive saves of the same unchanged PO (as the operator did).
    let nextId = 100;
    for (let save = 1; save <= 3; save++) {
      // Rows detached from the PO are no longer returned by the PO-scoped select.
      const live = detailItems.filter((r) => r.customerPoId === 7);
      const res = await request(testApp)
        .patch("/api/customer-po/7")
        .send({
          items: live.map((r) => ({
            id: r.id,
            customerRfqId: r.customerRfqId,
            customerRfqItemId: r.customerRfqItemId,
            partNo: r.partNo,
            qty: Number(r.qty),
            unitPrice: 5,
          })),
        });
      expect(res.status).toBe(200);

      // Apply the writes to the in-memory store so the next save sees them.
      for (const c of updateItemCalls) {
        const row = detailItems.find((r) => r.id === c.id);
        if (row) Object.assign(row, c.vals);
      }
      for (const v of insertedItems) {
        detailItems.push({ id: nextId++, createdAt: new Date("2025-01-05"), ...v });
      }
      updateItemIds.length = 0;
      updateItemCalls.length = 0;
      insertedItems.length = 0;

      // After every save the PO still has exactly its 2 lines.
      expect(detailItems.filter((r) => r.customerPoId === 7)).toHaveLength(2);
    }
    // No row was ever detached or hard-deleted, and ids stayed stable.
    expect(detailItems.filter((r) => r.customerPoId == null)).toHaveLength(0);
    expect(deleteItemIds).toHaveLength(0);
  });

  it("matches an id-less payload to stored rows by partNo and updates them in place", async () => {
    // Older clients / the WhatsApp flows send no row id: the fallback match must
    // still resolve the stored row instead of inserting a duplicate.
    detailRow = { ...insertedPo };
    detailItems = [
      {
        id: 42,
        customerPoId: 7,
        customerRfqItemId: null,
        customerRfqId: null,
        partNo: "P1",
        lineItem: null,
        description: null,
        qty: "1.0000",
        unitPrice: "5.0000",
        createdAt: new Date("2025-01-03"),
        deliveryStatus: "pending",
      },
    ];
    const res = await request(testApp)
      .patch("/api/customer-po/7")
      .send({ items: [{ partNo: "P1", qty: 3, unitPrice: 9 }] });
    expect(res.status).toBe(200);
    expect(updateItemIds).toContain(42);
    expect(insertedItems).toHaveLength(0);
  });

  it("matches a repeated line to a distinct stored row (one update, one insert)", async () => {
    detailRow = { ...insertedPo };
    detailItems = [
      {
        id: 42,
        customerPoId: 7,
        customerRfqItemId: null,
        customerRfqId: null,
        partNo: "P1",
        lineItem: null,
        description: null,
        qty: "1.0000",
        unitPrice: "5.0000",
        createdAt: new Date("2025-01-03"),
        deliveryStatus: "pending",
      },
    ];
    // The operator duplicated the line in the form: the stored row is reused for
    // the first occurrence and the second becomes a genuinely new row.
    const res = await request(testApp)
      .patch("/api/customer-po/7")
      .send({
        items: [
          { partNo: "P1", qty: 1, unitPrice: 5 },
          { partNo: "P1", qty: 4, unitPrice: 6 },
        ],
      });
    expect(res.status).toBe(200);
    expect(updateItemIds).toEqual([42]);
    expect(insertedItems).toHaveLength(1);
    expect(insertedItems[0].qty).toBe("4");
  });

  it("inserts every item when nothing was already attached (previous rows empty)", async () => {
    detailRow = { ...insertedPo };
    detailItems = []; // no previous rows → nothing to update or cancel
    const res = await request(testApp)
      .patch("/api/customer-po/7")
      .send({ items: [{ partNo: "P1", qty: 1 }] });
    expect(res.status).toBe(200);
    expect(updateCalls.find((u) => u.deliveryStatus === "cancelled")).toBeUndefined();
    expect(insertedItems).toHaveLength(1);
  });

  it("rejects editing a PO that is already sent (no session role)", async () => {
    sessionState.role = undefined;
    detailRow = { ...insertedPo, status: "sent" };
    const res = await request(testApp).patch("/api/customer-po/7").send({ buyerName: "X" });
    expect(res.status).toBe(403);
  });

  it("rejects editing a sent PO for a non-privileged role", async () => {
    sessionState.role = "data_entry";
    detailRow = { ...insertedPo, status: "sent" };
    const res = await request(testApp).patch("/api/customer-po/7").send({ buyerName: "X" });
    expect(res.status).toBe(400);
  });

  it("allows an admin to fully edit a sent PO", async () => {
    sessionState.role = "admin";
    detailRow = { ...insertedPo, status: "sent" };
    detailItems = [];
    const res = await request(testApp)
      .patch("/api/customer-po/7")
      .send({ buyerName: "X", notes: "n" });
    expect(res.status).toBe(200);
    expect(res.body.buyerName).toBe("X");
    expect(res.body.notes).toBe("n");
  });

  it("allows a manager to fully edit a sent PO", async () => {
    sessionState.role = "manager";
    detailRow = { ...insertedPo, status: "sent" };
    detailItems = [];
    const res = await request(testApp)
      .patch("/api/customer-po/7")
      .send({ buyerName: "Manager edit" });
    expect(res.status).toBe(200);
    expect(res.body.buyerName).toBe("Manager edit");
  });

  it("returns 404 when the PO does not exist", async () => {
    detailRow = null;
    const res = await request(testApp).patch("/api/customer-po/999").send({ buyerName: "X" });
    expect(res.status).toBe(404);
  });
});

describe("DELETE /api/customer-po/:id", () => {
  it("deletes a draft PO", async () => {
    detailRow = { ...insertedPo };
    const res = await request(testApp).delete("/api/customer-po/7");
    expect(res.status).toBe(204);
  });

  it("rejects deleting a PO that is already sent", async () => {
    detailRow = { ...insertedPo, status: "sent" };
    const res = await request(testApp).delete("/api/customer-po/7");
    expect(res.status).toBe(400);
  });

  it("returns 404 when the PO does not exist", async () => {
    detailRow = null;
    const res = await request(testApp).delete("/api/customer-po/999");
    expect(res.status).toBe(404);
  });
});

describe("PATCH /api/customer-po/items/:itemId/highlight", () => {
  it("sets a highlight color + note (admin)", async () => {
    sessionState.role = "admin";
    detailItems = [{ id: 42, customerPoId: 7 }];
    const res = await request(testApp)
      .patch("/api/customer-po/items/42/highlight")
      .send({ highlightColor: "yellow", highlightNote: "متابعة مع العميل" });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      ok: true,
      itemId: 42,
      highlightColor: "yellow",
      highlightNote: "متابعة مع العميل",
    });
    expect(updateCalls).toContainEqual({
      highlightColor: "yellow",
      highlightNote: "متابعة مع العميل",
    });
  });

  it("clears the highlight with { clear: true } (purchasing)", async () => {
    sessionState.role = "purchasing";
    detailItems = [{ id: 42, customerPoId: 7 }];
    const res = await request(testApp)
      .patch("/api/customer-po/items/42/highlight")
      .send({ clear: true });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, highlightColor: null, highlightNote: null });
    expect(updateCalls).toContainEqual({ highlightColor: null, highlightNote: null });
  });

  it("rejects an unknown color", async () => {
    sessionState.role = "admin";
    detailItems = [{ id: 42, customerPoId: 7 }];
    const res = await request(testApp)
      .patch("/api/customer-po/items/42/highlight")
      .send({ highlightColor: "neon" });
    expect(res.status).toBe(400);
  });

  it("returns 404 when the item does not exist", async () => {
    sessionState.role = "admin";
    detailItems = [];
    const res = await request(testApp)
      .patch("/api/customer-po/items/999/highlight")
      .send({ highlightColor: "yellow" });
    expect(res.status).toBe(404);
  });

  it("403 for a role without the customer-po page", async () => {
    sessionState.role = "viewer";
    detailItems = [{ id: 42, customerPoId: 7 }];
    const res = await request(testApp)
      .patch("/api/customer-po/items/42/highlight")
      .send({ highlightColor: "yellow" });
    expect(res.status).toBe(403);
    expect(updateCalls).toHaveLength(0);
  });

  it("403 without a session role", async () => {
    sessionState.role = undefined;
    const res = await request(testApp)
      .patch("/api/customer-po/items/42/highlight")
      .send({ highlightColor: "yellow" });
    expect(res.status).toBe(403);
  });

  describe("customer PO number uniqueness", () => {
    const basePo = {
      customerPoNo: "CPO-UNIQ-1",
      customerName: "Acme",
      items: [{ partNo: "P1", lineItem: "L1", qty: 2 }],
    };

    it("POST rejects an already-used customer PO number (case-insensitive)", async () => {
      duplicatePoRows = [{ id: 9 }];
      const res = await request(testApp)
        .post("/api/customer-po")
        .send({ ...basePo, customerPoNo: "cpo-uniq-1" });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe("رقم أمر شراء العميل مستخدم بالفعل — اختر رقماً آخر");
    });

    it("POST allows a fresh number when none exists", async () => {
      duplicatePoRows = [];
      const res = await request(testApp).post("/api/customer-po").send(basePo);
      expect(res.status).toBe(201);
    });

    it("PATCH keeps an unchanged (own) number usable", async () => {
      detailRow = { ...insertedPo, id: 7, customerPoNo: "CPO-UNIQ-1" };
      duplicatePoRows = [];
      const res = await request(testApp)
        .patch("/api/customer-po/7")
        .send({ customerPoNo: "CPO-UNIQ-1", customerName: "Acme" });
      expect(res.status).toBe(200);
    });

    it("PATCH rejects changing to another PO's number", async () => {
      detailRow = { ...insertedPo, id: 7, customerPoNo: "CPO-UNIQ-1" };
      duplicatePoRows = [{ id: 9 }];
      const res = await request(testApp)
        .patch("/api/customer-po/7")
        .send({ customerPoNo: "CPO-UNIQ-2", customerName: "Acme" });
      expect(res.status).toBe(400);
    });

    it("GET /check-number reports availability", async () => {
      duplicatePoRows = [];
      const free = await request(testApp).get("/api/customer-po/check-number?value=PO-X");
      expect(free.status).toBe(200);
      expect(free.body.available).toBe(true);

      duplicatePoRows = [{ id: 3 }];
      const taken = await request(testApp).get("/api/customer-po/check-number?value=po-x");
      expect(taken.status).toBe(200);
      expect(taken.body.available).toBe(false);
    });

    it("GET /check-number with no value is available", async () => {
      const res = await request(testApp).get("/api/customer-po/check-number");
      expect(res.status).toBe(200);
      expect(res.body.available).toBe(true);
    });
  });
});

// A customer can cancel an order after it was entered (EDC cancelled P26E20855
// two hours later). The record is kept and marked «ملغي» with zeroed lines, so
// nothing downstream can quote, invoice or deliver against a withdrawn order.
describe("Cancelling a customer PO (ملغي)", () => {
  const item = (id: number, over: Record<string, any> = {}) => ({
    id,
    customerPoId: 7,
    customerRfqId: null,
    customerRfqItemId: null,
    partNo: `P${id}`,
    lineItem: `L${id}`,
    description: "بند",
    uom: "pc",
    qty: "5.0000",
    unitPrice: "10.0000",
    deliveryDate: null,
    deliveryStatus: "pending",
    totalDeliveredQty: null,
    createdAt: new Date("2025-01-03"),
    ...over,
  });

  it("marks the PO cancelled, zeroes every line, and records who/when/why", async () => {
    detailRow = { ...insertedPo, status: "sent" };
    detailItems = [item(11), item(12)];

    const res = await request(testApp)
      .post("/api/customer-po/7/cancel")
      .send({ reason: "العميل ألغى الأمر" });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe("cancelled");
    expect(res.body.cancelReason).toBe("العميل ألغى الأمر");
    expect(res.body.cancelledByName).toBe("Tester");
    expect(res.body.cancelledAt).toBeTruthy();
    // The derived status must never present a cancelled order as a draft.
    expect(res.body.fulfillmentStatus.stage).toBe("cancelled");
    expect(res.body.fulfillmentStatus.label).toBe("ملغي");
    // Every line of the PO is zeroed, and the status it had is kept for reopen.
    expect(updateItemIds.sort((a, b) => a - b)).toEqual([11, 12]);
    expect(updateItemCalls.filter((u) => u.vals.qty === "0")).toHaveLength(2);
    expect(updateCalls).toContainEqual(expect.objectContaining({ statusBeforeCancel: "sent" }));
    // The cancellation is audited like the other state changes.
    expect(insertedAuditActions()).toContain("customer_po.cancelled");
  });

  it("refuses to cancel a PO with a delivered line (delivery history must add up)", async () => {
    detailRow = { ...insertedPo, status: "sent" };
    detailItems = [item(11, { deliveryStatus: "delivered", totalDeliveredQty: "5.0000" })];

    const res = await request(testApp).post("/api/customer-po/7/cancel").send({});

    expect(res.status).toBe(409);
    expect(res.body.error).toContain("تسليمات العميل");
    expect(updateCalls).toHaveLength(0);
    expect(updateItemCalls).toHaveLength(0);
  });

  it("refuses to cancel an already-cancelled PO", async () => {
    detailRow = { ...insertedPo, status: "cancelled" };
    const res = await request(testApp).post("/api/customer-po/7/cancel").send({});
    expect(res.status).toBe(409);
    expect(updateCalls).toHaveLength(0);
  });

  it("returns 404 when the PO does not exist", async () => {
    detailRow = null;
    const res = await request(testApp).post("/api/customer-po/999/cancel").send({});
    expect(res.status).toBe(404);
  });

  it("PATCH refuses a cancelled PO: no drift back to active, no re-quantifying", async () => {
    detailRow = { ...insertedPo, status: "cancelled" };
    detailItems = [item(11)];

    const res = await request(testApp)
      .patch("/api/customer-po/7")
      .send({ status: "sent", items: [{ id: 11, partNo: "P11", qty: 3 }] });

    expect(res.status).toBe(409);
    expect(res.body.error).toContain("ملغي");
    expect(updateCalls).toHaveLength(0);
    expect(updateItemCalls).toHaveLength(0);
  });

  it("PATCH refuses status:cancelled — cancelling goes through the audited action", async () => {
    detailRow = { ...insertedPo };
    const res = await request(testApp).patch("/api/customer-po/7").send({ status: "cancelled" });
    expect(res.status).toBe(400);
    expect(updateCalls).toHaveLength(0);
  });

  it("DELETE refuses a cancelled PO (its record is kept)", async () => {
    detailRow = { ...insertedPo, status: "cancelled" };
    const res = await request(testApp).delete("/api/customer-po/7");
    expect(res.status).toBe(400);
    expect(res.body.error).toContain("ملغي");
  });

  it("reopen restores the status the PO had before and clears the cancellation", async () => {
    detailRow = {
      ...insertedPo,
      status: "cancelled",
      statusBeforeCancel: "sent",
      cancelReason: "العميل ألغى الأمر",
      cancelledByName: "Tester",
      cancelledAt: new Date("2025-02-01"),
    };

    const res = await request(testApp).post("/api/customer-po/7/reopen").send({});

    expect(res.status).toBe(200);
    expect(res.body.status).toBe("sent");
    expect(res.body.cancelReason).toBeNull();
    expect(res.body.cancelledByName).toBeNull();
    expect(res.body.cancelledAt).toBeNull();
    expect(insertedAuditActions()).toContain("customer_po.reopened");
  });

  it("reopen refuses a PO that is not cancelled", async () => {
    detailRow = { ...insertedPo };
    const res = await request(testApp).post("/api/customer-po/7/reopen").send({});
    expect(res.status).toBe(409);
  });
});

describe("customer PO numbering", () => {
  const createDraft = (poNo: string) =>
    request(testApp)
      .post("/api/customer-po")
      .send({
        customerPoNo: poNo,
        customerName: "Acme",
        items: [{ partNo: "P1", qty: 1, unitPrice: 1 }],
      });

  it("never reissues the number of a deleted draft", async () => {
    // Live bug (2026-12-22): CPO-2026-000496 belonged to the deleted P26E20855
    // record and was handed to P26E20844 the same day. The number must come
    // from the permanent counter, so deleting the newest record frees nothing.
    const first = await createDraft("PO-DEL-1");
    expect(first.status).toBe(201);
    const firstNo = first.body.internalPoNo as string;

    detailRow = { ...insertedPo, id: 7, internalPoNo: firstNo, status: "draft" };
    const del = await request(testApp).delete("/api/customer-po/7");
    expect(del.status).toBe(204);

    const second = await createDraft("PO-DEL-2");
    expect(second.status).toBe(201);
    const secondNo = second.body.internalPoNo as string;
    expect(secondNo).not.toBe(firstNo);
    expect(Number(secondNo.slice(-6))).toBeGreaterThan(Number(firstNo.slice(-6)));
  });
});
