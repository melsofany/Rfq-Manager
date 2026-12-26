import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

const H = vi.hoisted(() => {
  const state = {
    /** Rows returned for HR employees. */
    employeeRows: [] as Record<string, unknown>[],
    /** Punches returned for the range. */
    punchRows: [] as Record<string, unknown>[],
  };
  return { state };
});

vi.mock("@workspace/db", () => {
  const table = (name: string) => ({ __table: name });
  const employeesTable = table("employees");
  const hrEmployeesTable = table("hrEmployees");
  return {
    employeesTable,
    hrEmployeesTable,
    hrSettingsTable: table("hrSettings"),
    hrAttendancePunchesTable: table("punches"),
    hrAttendanceDevicesTable: table("devices"),
    hrLeaveRequestsTable: table("leaveRequests"),
    hrLeaveTypesTable: table("leaveTypes"),
    hrMissionsTable: table("missions"),
    hrAttendanceExceptionsTable: table("attendanceExceptions"),
    hrPublicHolidaysTable: table("hrPublicHolidays"),
    db: {
      select: () => ({
        from: (t: { __table: string }) => {
          const rowsFor = () => {
            if (t.__table === "hrEmployees") return H.state.employeeRows;
            if (t.__table === "punches") return H.state.punchRows;
            if (t.__table === "employees")
              return [{ role: "admin", permissions: null, isActive: true }];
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
    },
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
}));

vi.mock("../middlewares/auth", () => ({
  requireAuth: (req: { session?: unknown }, _res: unknown, next: () => void) => {
    req.session = { employeeId: 1, role: "admin" };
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

/** Cairo's calendar day, the day the attendance window is measured against. */
const cairoToday = () =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Cairo" }).format(new Date());

const daysFrom = (ymd: string, n: number) => {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

/** A new hire: on the books from 24 Dec, no punch on record. */
const newHire = {
  id: 7,
  employeeNo: "26940003",
  fullName: "احمد صبحي",
  department: "Procurement",
  biometricPin: "26940003",
  status: "active",
  hireDate: "2026-12-24",
};

beforeEach(() => {
  H.state.employeeRows = [newHire];
  H.state.punchRows = [];
});

describe("attendance respects the hire date", () => {
  it("does not list a day before the employee joined", async () => {
    const res = await request(app).get("/api/hr/attendance?date=2026-12-20");
    expect(res.status).toBe(200);
    expect(res.body.rows).toHaveLength(0);
    // The reported symptom: a person hired on the 24th counted absent from the
    // 1st, so the day screen said «غائب» about someone who was not yet employed.
    expect(res.body.totals.absent).toBe(0);
  });

  it("still reports the employee from the hire date onwards", async () => {
    const res = await request(app).get("/api/hr/attendance?date=2026-12-24");
    expect(res.status).toBe(200);
    expect(res.body.rows).toHaveLength(1);
    expect(res.body.rows[0].absent).toBe(true);
    expect(res.body.totals.absent).toBe(1);
  });

  it("charges no absence before the hire date in the range report", async () => {
    const res = await request(app).get("/api/hr/attendance/range?from=2026-12-01&to=2026-12-26");
    expect(res.status).toBe(200);
    expect(res.body.rows.map((r: { date: string }) => r.date)).toEqual([
      "2026-12-24",
      "2026-12-25",
      "2026-12-26",
    ]);
    expect(res.body.employees[0].absentDays).toBe(3);
    expect(res.body.totals.absentDays).toBe(3);
  });

  it("keeps a punch on a day after the hire date as that day's attendance", async () => {
    H.state.punchRows = [
      { pin: "26940003", punchedAt: "2026-12-26 10:57:14", status: "0" },
      { pin: "26940003", punchedAt: "2026-12-26 17:05:00", status: "1" },
    ];
    const res = await request(app).get("/api/hr/attendance/range?from=2026-12-24&to=2026-12-26");
    expect(res.status).toBe(200);
    expect(res.body.employees[0].presentDays).toBe(1);
    expect(res.body.employees[0].absentDays).toBe(2);
  });
});

describe("attendance does not charge a day that has not happened yet", () => {
  it("stops the window at today, so a month still running has no absence ahead", async () => {
    const today = cairoToday();
    H.state.employeeRows = [{ ...newHire, hireDate: "2020-01-01" }];
    const res = await request(app).get(
      `/api/hr/attendance/range?from=${today}&to=${daysFrom(today, 10)}`,
    );
    expect(res.status).toBe(200);
    const dates = res.body.rows.map((r: { date: string }) => r.date);
    expect(dates.every((d: string) => d <= today)).toBe(true);
    // Only today can be judged; the ten days ahead are not missed days.
    expect(dates).toHaveLength(1);
  });

  it("returns an empty report for a range that is entirely in the future", async () => {
    const today = cairoToday();
    const res = await request(app).get(
      `/api/hr/attendance/range?from=${daysFrom(today, 1)}&to=${daysFrom(today, 5)}`,
    );
    expect(res.status).toBe(200);
    expect(res.body.rows).toHaveLength(0);
    expect(res.body.totals.absentDays).toBe(0);
  });
});
