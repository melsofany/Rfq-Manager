import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

/**
 * The permissions editor offers `hr` (see the page) and `hr:edit` (change it)
 * separately. The API used to check only `hr`, so a read-only HR user could
 * still create employees, edit salaries and approve a payroll.
 */
const H = vi.hoisted(() => {
  const state = {
    role: "manager" as string,
    permissions: null as Record<string, boolean> | null,
    settingRows: [] as Record<string, unknown>[],
    insertCalls: 0,
  };
  return { state };
});

vi.mock("@workspace/db", () => {
  const table = (name: string) => ({ __table: name });
  const db = {
    select: () => ({
      from: (t: { __table: string }) => {
        const rowsFor = () => {
          if (t.__table === "employees")
            return [{ role: H.state.role, permissions: H.state.permissions, isActive: true }];
          if (t.__table === "hrEmployees") return [];
          if (t.__table === "hrSettings") return H.state.settingRows;
          return [];
        };
        const chain: Record<string, unknown> = {};
        const self = () => chain;
        chain.where = self;
        chain.orderBy = self;
        chain.innerJoin = self;
        chain.limit = async () => rowsFor();
        chain.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
          Promise.resolve(rowsFor()).then(resolve, reject);
        return chain;
      },
    }),
    insert: () => ({
      values: () => {
        H.state.insertCalls += 1;
        const chain: Record<string, unknown> = {};
        chain.returning = async () => [{ id: 1, employeeNo: "26940001" }];
        chain.then = (resolve: (v: unknown) => unknown) => Promise.resolve([]).then(resolve);
        return chain;
      },
    }),
    update: () => ({ set: () => ({ where: () => Promise.resolve([]) }) }),
  };
  return {
    db,
    employeesTable: table("employees"),
    hrEmployeesTable: table("hrEmployees"),
    hrSettingsTable: table("hrSettings"),
    hrAttendancePunchesTable: table("punches"),
    hrAttendanceDevicesTable: table("devices"),
    hrLeaveRequestsTable: table("leaveRequests"),
    hrLeaveTypesTable: table("leaveTypes"),
    hrMissionsTable: table("missions"),
    hrAttendanceExceptionsTable: table("attendanceExceptions"),
    hrPublicHolidaysTable: table("hrPublicHolidays"),
  };
});

vi.mock("drizzle-orm", () => ({
  and: (...a: unknown[]) => ({ __and: a }),
  eq: (col: unknown, value: unknown) => ({ __eq: [col, value] }),
  gte: (col: unknown, value: unknown) => ({ __gte: [col, value] }),
  lt: (col: unknown, value: unknown) => ({ __lt: [col, value] }),
  lte: (col: unknown, value: unknown) => ({ __lte: [col, value] }),
  inArray: (col: unknown, values: unknown) => ({ __inArray: [col, values] }),
  desc: (col: unknown) => ({ __desc: col }),
  asc: (col: unknown) => ({ __asc: col }),
  sql: (...a: unknown[]) => ({ __sql: a }),
  isNotNull: (col: unknown) => ({ __isNotNull: col }),
}));

vi.mock("../middlewares/auth", () => ({
  requireAuth: (req: { session?: unknown }, _res: unknown, next: () => void) => {
    req.session = { employeeId: 1 };
    next();
  },
}));

vi.mock("../shared/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import router from "../modules/hr/routes";

const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  (req as unknown as { log: unknown }).log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  next();
});
app.use("/api", router);

const newEmployee = {
  employeeNo: "26940001",
  fullName: "محمد أحمد",
  fullNameEn: "Mohamed Ahmed",
  hireDate: "2026-03-01",
};

beforeEach(() => {
  H.state.role = "manager";
  H.state.permissions = null;
  H.state.settingRows = [];
  H.state.insertCalls = 0;
});

describe("writing in HR needs hr:edit, not just the page", () => {
  it("lets an admin write", async () => {
    H.state.role = "admin";
    const res = await request(app).post("/api/hr/employees").send(newEmployee);
    expect(res.status).toBe(201);
  });

  it("lets a manager write through the role default", async () => {
    H.state.role = "manager";
    H.state.permissions = null;
    const res = await request(app).post("/api/hr/employees").send(newEmployee);
    expect(res.status).toBe(201);
  });

  it("lets a manager write when the explicit map carries hr:edit", async () => {
    H.state.role = "manager";
    H.state.permissions = { hr: true, "hr:edit": true };
    const res = await request(app).post("/api/hr/employees").send(newEmployee);
    expect(res.status).toBe(201);
  });

  it("refuses a WRITE for a read-only HR grant", async () => {
    H.state.role = "manager";
    H.state.permissions = { hr: true };
    const res = await request(app).post("/api/hr/employees").send(newEmployee);
    expect(res.status).toBe(403);
    // Nothing was written: the gate runs before the handler.
    expect(H.state.insertCalls).toBe(0);
  });

  it("still lets the same read-only grant READ the page", async () => {
    H.state.role = "manager";
    H.state.permissions = { hr: true };
    const res = await request(app).get("/api/hr/employees");
    expect(res.status).toBe(200);
  });

  it("refuses everything to someone without the hr page at all", async () => {
    H.state.role = "purchasing";
    H.state.permissions = null;
    expect((await request(app).get("/api/hr/employees")).status).toBe(403);
    expect((await request(app).post("/api/hr/employees").send(newEmployee)).status).toBe(403);
  });
});

describe("an employee needs a hire date", () => {
  it("refuses a new employee with no hire date", async () => {
    H.state.role = "admin";
    const { hireDate: _omit, ...withoutHireDate } = newEmployee;
    const res = await request(app).post("/api/hr/employees").send(withoutHireDate);
    expect(res.status).toBe(400);
    expect(H.state.insertCalls).toBe(0);
  });
});
