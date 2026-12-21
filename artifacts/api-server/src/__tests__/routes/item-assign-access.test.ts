import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";

// ── drizzle-orm sentinels ───────────────────────────────────────────────────
vi.mock("drizzle-orm", () => ({
  eq: (left: any, right: any) => ({ __op: "eq", left, right }),
  and: (...args: any[]) => ({ __op: "and", args }),
  inArray: (left: any, right: any) => ({ __op: "inArray", left, right }),
  asc: (col: any) => ({ __op: "asc", col }),
  sql: Object.assign((strings: any, ...values: any[]) => ({ __op: "sql", strings, values }), {
    raw: (s: string) => ({ __op: "sql.raw", s }),
  }),
}));

function chainable(value: any, methods: Record<string, any> = {}): any {
  const obj: any = { then: (resolve: any) => Promise.resolve(value).then(resolve) };
  for (const [k, fn] of Object.entries(methods)) obj[k] = fn;
  return obj;
}

const employeesTable = { _: "employees", id: "id", role: "role", permissions: "permissions" };

/**
 * The employee row the access load sees. The ROLE lives here now, not in the
 * session: the gates read the database so a role change applies immediately.
 */
let employeeRow: { id: number; role: string; permissions: any; isActive: boolean } | null;

const dbMock: any = {
  select: vi.fn((_arg?: any) => ({
    from: vi.fn((table: any) => {
      if (table === employeesTable) {
        const rows = employeeRow ? [employeeRow] : [];
        return chainable(rows, {
          where: vi.fn(() => chainable(rows, { limit: vi.fn(() => chainable(rows)) })),
        });
      }
      return chainable([], {
        where: vi.fn(() => chainable([], { limit: vi.fn(() => chainable([])) })),
      });
    }),
  })),
};

vi.mock("@workspace/db", () => ({
  db: dbMock,
  employeesTable,
  rfqItemsTable: { _: "rfqItems" },
  rfqItemAssignmentsTable: { _: "assignments" },
  itemCategoriesTable: { _: "itemCategories" },
  auditLogTable: { _: "audit" },
}));

vi.mock("../../shared/logger", () => ({
  logger: { warn: () => {}, error: () => {}, info: () => {}, debug: () => {} },
}));

let hasAssignAccess: typeof import("../../modules/rfq/assignments").hasAssignAccess;
let hasAssignmentManageAccess: typeof import("../../modules/rfq/assignments").hasAssignmentManageAccess;

beforeAll(async () => {
  ({ hasAssignAccess, hasAssignmentManageAccess } = await import("../../modules/rfq/assignments"));
});

beforeEach(() => {
  vi.clearAllMocks();
  employeeRow = null;
});

/** A request whose session may still carry a stale role — the row decides. */
const req = (role: string, sessionRole = role) => ({
  session: { employeeId: 7, role: sessionRole },
});

/** Point the mocked DB at a row with this role (and optional explicit map). */
const withRow = (role: string, permissions: any = null) => {
  employeeRow = { id: 7, role, permissions, isActive: true };
};

describe("hasAssignAccess (rfq:assign)", () => {
  it("admin is always allowed", async () => {
    withRow("admin");
    expect(await hasAssignAccess(req("admin"))).toBe(true);
  });

  it("purchasing + manager are allowed by role default", async () => {
    withRow("purchasing");
    expect(await hasAssignAccess(req("purchasing"))).toBe(true);
    withRow("manager");
    expect(await hasAssignAccess(req("manager"))).toBe(true);
  });

  it("data_entry is NOT allowed by default", async () => {
    withRow("data_entry");
    expect(await hasAssignAccess(req("data_entry"))).toBe(false);
  });

  it("an explicit grant lets an admin hand a buyer the assign action", async () => {
    // The point of the key: a buyer can assign without becoming a manager.
    withRow("data_entry", { rfq: true, "rfq:assign": true });
    expect(await hasAssignAccess(req("data_entry"))).toBe(true);
  });

  it("an explicit map that omits the key revokes even for purchasing", async () => {
    withRow("purchasing", { rfq: true });
    expect(await hasAssignAccess(req("purchasing"))).toBe(false);
  });

  it("uses the row's role, not a stale admin role in the session", async () => {
    withRow("data_entry");
    expect(await hasAssignAccess(req("data_entry", "admin"))).toBe(false);
  });

  it("refuses when the employee row is missing or inactive", async () => {
    employeeRow = null;
    expect(await hasAssignAccess(req("admin"))).toBe(false);
    employeeRow = { id: 7, role: "admin", permissions: null, isActive: false };
    expect(await hasAssignAccess(req("admin"))).toBe(false);
  });
});

describe("hasAssignmentManageAccess (approve a classification)", () => {
  it("allows admin and manager", async () => {
    withRow("admin");
    expect(await hasAssignmentManageAccess(req("admin"))).toBe(true);
    withRow("manager");
    expect(await hasAssignmentManageAccess(req("manager"))).toBe(true);
  });

  it("refuses purchasing and data_entry regardless of the rfq:assign grant", async () => {
    // Approving moves KPI responsibility between employees, so it stays a
    // manager/admin decision. The `rfq:assign` grant deliberately does NOT open it.
    withRow("purchasing", { rfq: true, "rfq:assign": true });
    expect(await hasAssignmentManageAccess(req("purchasing"))).toBe(false);
    withRow("data_entry", { rfq: true, "rfq:assign": true });
    expect(await hasAssignmentManageAccess(req("data_entry"))).toBe(false);
  });

  it("refuses an anonymous session", async () => {
    expect(await hasAssignmentManageAccess({ session: {} })).toBe(false);
  });

  it("refuses a session that still says manager after a demotion", async () => {
    withRow("purchasing");
    expect(await hasAssignmentManageAccess(req("purchasing", "manager"))).toBe(false);
  });
});
