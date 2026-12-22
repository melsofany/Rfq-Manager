import { describe, it, expect, vi, beforeEach } from "vitest";

// ── The database handle, hoisted ────────────────────────────────────────────
// `vi.mock` is hoisted above every import, so the mock (and the rows it serves)
// must be created inside `vi.hoisted` — a plain top-level `const` is still in
// its temporal dead zone when the factory runs.
const h = vi.hoisted(() => {
  const auditLogTable = { _: "auditLog", id: "id" };
  const customerRfqItemsTable = {
    _: "customerRfqItems",
    id: "id",
    customerRfqId: "customerRfqId",
    lineItem: "lineItem",
    partNo: "partNo",
    description: "description",
    itemMasterId: "itemMasterId",
    isCancelled: "isCancelled",
  };
  const customerRfqsTable = {
    _: "customerRfqs",
    id: "id",
    customerId: "customerId",
    customerName: "customerName",
  };
  const itemMasterTable = {
    _: "itemMaster",
    id: "id",
    displayDescription: "displayDescription",
    normalizedDescription: "normalizedDescription",
  };

  const state = {
    rfqRows: [] as any[],
    itemRows: [] as any[],
    masterRows: [] as any[],
    itemUpdates: [] as Array<{ vals: any; id: number }>,
    masterUpdates: [] as Array<{ vals: any; id: number }>,
    audits: [] as any[],
  };

  function thenable(value: any): any {
    const p = Promise.resolve(value);
    return { then: p.then.bind(p), catch: p.catch.bind(p) };
  }

  /** A select chain: every method returns itself and awaiting it yields `rows`. */
  function chain(rows: any[]): any {
    const self: any = thenable(rows);
    self.from = () => self;
    self.innerJoin = () => self;
    self.where = () => self;
    self.limit = () => self;
    return self;
  }

  const dbMock: any = {
    select: () => ({
      from: (table: any) => {
        if (table === customerRfqsTable) return chain(state.rfqRows);
        if (table === itemMasterTable) return chain(state.masterRows);
        return chain(state.itemRows);
      },
    }),
    update: (table: any) => ({
      set: (vals: any) => ({
        where: (cond: any) => {
          const id = cond?.right;
          if (table === customerRfqItemsTable) {
            state.itemUpdates.push({ vals, id });
            const row = state.itemRows.find((r) => r.id === id);
            if (row) Object.assign(row, vals);
          } else if (table === itemMasterTable) {
            state.masterUpdates.push({ vals, id });
            const row = state.masterRows.find((r) => r.id === id);
            if (row) Object.assign(row, vals);
          }
          return thenable(undefined);
        },
      }),
    }),
    insert: () => ({
      values: (vals: any) => {
        state.audits.push(vals);
        return thenable(undefined);
      },
    }),
  };

  return {
    auditLogTable,
    customerRfqItemsTable,
    customerRfqsTable,
    itemMasterTable,
    dbMock,
    state,
  };
});

vi.mock("drizzle-orm", () => ({
  eq: (left: any, right: any) => ({ __op: "eq", left, right }),
  ne: (left: any, right: any) => ({ __op: "ne", left, right }),
  and: (...args: any[]) => ({ __op: "and", args }),
  isNotNull: (col: any) => ({ __op: "isNotNull", col }),
  inArray: (left: any, right: any) => ({ __op: "inArray", left, right }),
  sql: Object.assign((strings: any, ...values: any[]) => ({ __op: "sql", strings, values }), {
    raw: (s: string) => ({ __op: "sql.raw", s }),
  }),
}));

vi.mock("@workspace/db", () => ({
  db: h.dbMock,
  auditLogTable: h.auditLogTable,
  customerRfqItemsTable: h.customerRfqItemsTable,
  customerRfqsTable: h.customerRfqsTable,
  itemMasterTable: h.itemMasterTable,
}));

vi.mock("../../shared/logger", () => ({
  logger: { warn: () => {}, error: () => {}, info: () => {}, debug: () => {} },
}));

import {
  findIdentitySiblings,
  lineIdentityKey,
  propagateDescriptionToIdentity,
  relinkIdentitySiblings,
} from "../../modules/rfq/identity-propagation";

beforeEach(() => {
  const s = h.state;
  s.itemUpdates.length = 0;
  s.masterUpdates.length = 0;
  s.audits.length = 0;
  s.rfqRows = [{ customerId: 1, customerName: "EDC" }];
  s.masterRows = [
    { id: 20859, displayDescription: "MEGAPHONE, OLD", normalizedDescription: "megaphone old" },
  ];
  s.itemRows = [
    // The line being edited.
    {
      id: 23826,
      customerRfqId: 5922,
      lineItem: "5420.027.GENRAL.7731",
      partNo: null,
      description: "MEGAPHONE, OLD",
      itemMasterId: 20859,
      customerId: 1,
      customerName: "EDC",
    },
    // The SAME item in an older request — the one the old key never matched.
    {
      id: 20511,
      customerRfqId: 5289,
      lineItem: "5420.027.GENRAL.7731",
      partNo: null,
      description: "MEGAPHONE, OLD",
      itemMasterId: 2526,
      customerId: 1,
      customerName: "EDC",
    },
    // A different item at the SAME customer.
    {
      id: 20512,
      customerRfqId: 5289,
      lineItem: "5420.028.GENRAL.7732",
      partNo: null,
      description: "OTHER ITEM",
      itemMasterId: null,
      customerId: 1,
      customerName: "EDC",
    },
    // The SAME number at a DIFFERENT customer.
    {
      id: 30001,
      customerRfqId: 6000,
      lineItem: "5420.027.GENRAL.7731",
      partNo: null,
      description: "MEGAPHONE, OLD",
      itemMasterId: null,
      customerId: 2,
      customerName: "OTHER CUSTOMER",
    },
  ];
});

describe("lineIdentityKey", () => {
  it("strips the punctuation the old SQL key kept, so both sides now agree", () => {
    const li = "5420.027.GENRAL.7731";
    // What the approval path compared against (whitespace stripped only): the
    // two sides could never be equal, which is why propagation never happened.
    const oldSqlKey = li.toLowerCase().replace(/\s/g, "");
    expect(oldSqlKey).not.toBe(lineIdentityKey(li));
    // What the code side produced all along — now the single key for both.
    expect(lineIdentityKey(li)).toBe("5420027genral7731");
  });

  it("folds case, spaces and Arabic spelling the same way", () => {
    expect(lineIdentityKey(" 5420.027.genral.7731 ")).toBe("5420027genral7731");
    expect(lineIdentityKey(null)).toBe("");
  });
});

describe("findIdentitySiblings", () => {
  it("finds the same item in an older request and skips other items and customers", async () => {
    const siblings = await findIdentitySiblings({
      id: 23826,
      customerRfqId: 5922,
      lineItem: "5420.027.GENRAL.7731",
    });
    expect(siblings.map((s) => s.id)).toEqual([20511]);
  });

  it("never treats a line without a number as an identity", async () => {
    const siblings = await findIdentitySiblings({
      id: 23826,
      customerRfqId: 5922,
      lineItem: null,
    });
    expect(siblings).toEqual([]);
  });
});

describe("relinkIdentitySiblings", () => {
  it("points every line of the item at one record and audits the change", async () => {
    const changed = await relinkIdentitySiblings(
      { id: 23826, customerRfqId: 5922, lineItem: "5420.027.GENRAL.7731" },
      20859,
      716,
    );
    expect(changed).toEqual([20511]);
    expect(h.state.itemUpdates).toEqual([{ id: 20511, vals: { itemMasterId: 20859 } }]);
    expect(h.state.audits).toHaveLength(1);
    expect(h.state.audits[0].action).toBe("customer_rfq.item_code_propagated");
    expect(h.state.audits[0].employeeId).toBe(716);
  });
});

describe("propagateDescriptionToIdentity", () => {
  it("carries the edit to the other line and to the item record, and audits it", async () => {
    const changed = await propagateDescriptionToIdentity(
      {
        id: 23826,
        customerRfqId: 5922,
        lineItem: "5420.027.GENRAL.7731",
        description: "MEGAPHONE, OLD",
        itemMasterId: 20859,
      },
      "MEGAPHONE, NEW",
      716,
    );
    expect(changed).toEqual([20511]);
    expect(h.state.itemUpdates).toEqual([{ id: 20511, vals: { description: "MEGAPHONE, NEW" } }]);
    expect(h.state.masterUpdates[0]).toMatchObject({
      id: 20859,
      vals: { displayDescription: "MEGAPHONE, NEW" },
    });
    expect(h.state.audits[0].action).toBe("customer_rfq.description_propagated");
  });
});
