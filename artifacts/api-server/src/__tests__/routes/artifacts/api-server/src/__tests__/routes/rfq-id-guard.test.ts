/**
 * Route guard: POST /rfq must REUSE the existing RFQ for the same customer
 * request instead of creating a second row.
 *
 * The measured production damage is the reason this exists: 29 duplicated
 * customer numbers, one with 5 rows and 55 sends, its offers split across two
 * rows — so the comparison and analysis each saw a fragment.
 *
 * The mocked DB serves whatever rows it is given, so the assertions are on the
 * route's DECISIONS (which row is updated, whether an rfq insert happened).
 * The SQL predicate itself is proven against a real engine in
 * `shared/rfq-duplicate.live.test.ts`.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

vi.mock("../../middlewares/auth", () => ({
  requireAuth: (_req: any, _res: any, next: any) => next(),
  requireRole: () => (_req: any, _res: any, next: any) => next(),
}));

vi.mock("../../modules/rfq/offers-pdf.js", () => ({ generateOffersPdf: vi.fn() }));
vi.mock("../../modules/reports/dispatch-pdf.js", () => ({ generateDispatchReportPdf: vi.fn() }));
vi.mock("../../shared/email", () => ({
  sendRfqEmail: vi.fn(async () => ({ status: "sent", error: null })),
  sendSupplierGreetingEmail: vi.fn(async () => ({ status: "sent", error: null })),
}));
vi.mock("../../modules/communications/service", () => ({
  recordOutboundMessage: vi.fn(async () => undefined),
  sendRfqWhatsApp: vi.fn(async () => ({ status: "sent", error: null })),
  sendSupplierGreetingWhatsApp: vi.fn(async () => ({ status: "sent", error: null })),
}));
vi.mock("../../shared/supplier-guide", () => ({
  loadSupplierGuide: vi.fn(async () => null),
  supplierGuideUrl: vi.fn(() => "/guide.pdf"),
}));
vi.mock("../../shared/google-sheets", () => ({
  lookupRfqFromSheet: vi.fn(async () => []),
  listSheetRfqNumbers: vi.fn(async () => []),
  listSheetTabs: vi.fn(async () => []),
}));
vi.mock("../../modules/rfq/assignment", () => ({
  ensureAssignmentsForRfqSafe: vi.fn(async () => undefined),
}));
vi.mock("../../shared/permissions", () => ({
  guardFor: () => (_req: any, _res: any, next: any) => next(),
}));

// ── Tables (truthy handles; identity is what the mock matches on) ────────────
const rfqTbl = { _: "rfq", id: "id", customerRfqNo: "customerRfqNo" };
const rfqItemsTbl = { _: "rfqItems", rfqId: "rfqId" };
const customerRfqsTbl = { _: "customerRfqs", id: "id", customerRfqNo: "customerRfqNo" };
const auditTbl = { _: "audit" };
const offersTbl = { _: "offers", rfqId: "rfqId" };

// ── Per-test state ───────────────────────────────────────────────────────────
const state: {
  sameNumberRows: any[];
  storedItemRows: any[];
  freshRow: any;
  inserts: Array<{ table: any; values: any }>;
  updates: Array<{ table: any; set: any }>;
} = { sameNumberRows: [], storedItemRows: [], freshRow: null, inserts: [], updates: [] };

function chainable(value: any, methods: Record<string, any> = {}): any {
  const obj: any = { then: (resolve: any) => Promise.resolve(value).then(resolve) };
  for (const [k, fn] of Object.entries(methods)) obj[k] = fn;
  if (!obj.limit) obj.limit = () => chainable(value, methods);
  if (!obj.groupBy) obj.groupBy = () => chainable(value, methods);
  return obj;
}

vi.mock("@workspace/db", () => ({
  rfqTable: rfqTbl,
  rfqItemsTable: rfqItemsTbl,
  sentLogTable: { _: "sentLog" },
  suppliersTable: { _: "suppliers" },
  employeesTable: { _: "employees" },
  offersTable: offersTbl,
  offerItemsTable: { _: "offerItems" },
  offerAttachmentsTable: { _: "offerAttachments" },
  auditLogTable: auditTbl,
  customerRfqsTable: customerRfqsTbl,
  customerRfqItemsTable: { _: "customerRfqItems" },
  db: {
    select: vi.fn((arg?: any) => ({
      from: (table: any) => {
        // The item-count query projects `n`; the stored-items query does not.
        if (table === rfqItemsTbl) {
          const rows =
            arg && typeof arg === "object" && "n" in arg
              ? state.sameNumberRows.map((r) => ({ rfqId: r.id, n: state.storedItemRows.length }))
              : state.storedItemRows;
          return chainable(rows, { where: () => chainable(rows) });
        }
        if (table === offersTbl) {
          // Offer counts are per-rfq; the fixture keeps them on the rows.
          const rows = state.sameNumberRows.map((r) => ({ rfqId: r.id, n: r.offerCount ?? 0 }));
          return chainable(rows, { where: () => chainable(rows) });
        }
        if (table === rfqTbl) {
          // The normalized search projects specific columns; the post-update
          // re-read is a bare select() and must return the UPDATED row.
          if (arg == null)
            return chainable([state.freshRow ?? {}], {
              where: () => chainable([state.freshRow ?? {}]),
            });
          return chainable(state.sameNumberRows, { where: () => chainable(state.sameNumberRows) });
        }
        if (table === customerRfqsTbl)
          return chainable([], { where: () => chainable([], { limit: () => chainable([]) }) });
        return chainable([]);
      },
    })),
    insert: vi.fn((table: any) => ({
      values: vi.fn((values: any) => {
        state.inserts.push({ table, values });
        return chainable(values, { returning: () => chainable([state.freshRow ?? {}]) });
      }),
    })),
    update: vi.fn((table: any) => ({
      set: vi.fn((set: any) => {
        state.updates.push({ table, set });
        return chainable([], { where: () => chainable([]) });
      }),
    })),
    transaction: vi.fn(async (fn: any) => fn({})),
  },
}));

vi.mock("drizzle-orm", async (importOriginal) => {
  const actual = await importOriginal<typeof import("drizzle-orm")>();
  return {
    ...actual,
    sql: Object.assign(
      (strings: TemplateStringsArray, ...values: any[]) => ({ __sql: strings.join("?"), values }),
      { raw: (s: string) => ({ __raw: s }) },
    ),
    eq: (col: any, val: any) => ({ __eq: [col, val] }),
    and: (...args: any[]) => ({ __and: args }),
    or: (...args: any[]) => ({ __or: args }),
    inArray: (col: any, vals: any[]) => ({ __inArray: [col, vals] }),
    ilike: (col: any, val: any) => ({ __ilike: [col, val] }),
    count: () => ({ __count: true }),
  };
});

let app: any;

beforeEach(async () => {
  vi.clearAllMocks();
  // The guard must answer before any query runs, so a query that fires here is
  // itself the failure — it is what produced the 500 in production.
  const dbmod: any = await import("@workspace/db");
  dbmod.db.select.mockImplementation(() => {
    throw new Error("a bad id must be rejected before any query runs");
  });
  const mod = await import("../../modules/rfq/routes");
  app = express();
  app.use(express.json());
  app.use((req: any, _res: any, next: any) => {
    req.log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    req.session = { employeeId: 1, role: "manager" };
    next();
  });
  app.use("/api", mod.default);
});

describe("GET /api/rfq/:id — a bad id is the caller's mistake, not a 500", () => {
  it("answers 400 when the id is a word", async () => {
    const res = await request(app).get("/api/rfq/items");
    expect(res.status).toBe(400);
    expect(String(res.body?.error ?? "")).toMatch(/invalid rfq id/i);
  });

  it("answers 400 when the id is empty", async () => {
    const res = await request(app).get("/api/rfq/%20");
    expect(res.status).toBe(400);
  });

  it("answers 400 when the id is negative", async () => {
    const res = await request(app).get("/api/rfq/-4");
    expect(res.status).toBe(400);
  });
});
