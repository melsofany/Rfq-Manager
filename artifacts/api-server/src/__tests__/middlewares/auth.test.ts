import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";
import type { Request, Response, NextFunction } from "express";

/**
 * The auth middleware now resolves the employee from the database on every
 * request, so these tests run against a mocked `@workspace/db` row instead of a
 * session object alone. That is the point of the change: the row decides.
 */
let row: {
  id: number;
  role: string;
  permissions: Record<string, boolean> | null;
  isActive: boolean;
} | null;

vi.mock("drizzle-orm", () => ({
  eq: (left: unknown, right: unknown) => ({ __op: "eq", left, right }),
}));

vi.mock("@workspace/db", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({ limit: () => Promise.resolve(row ? [row] : []) }),
      }),
    }),
  },
  employeesTable: { id: "id", role: "role", permissions: "permissions", isActive: "isActive" },
}));

let requireAuth: typeof import("../../middlewares/auth").requireAuth;
let requireRole: typeof import("../../middlewares/auth").requireRole;

beforeAll(async () => {
  ({ requireAuth, requireRole } = await import("../../middlewares/auth"));
});

beforeEach(() => {
  row = null;
});

function makeReq(session?: Record<string, unknown>): Request {
  return { session } as unknown as Request;
}

function makeRes() {
  const json = vi.fn().mockReturnThis();
  const status = vi.fn().mockReturnValue({ json });
  return { status, json } as unknown as Response;
}

const active = (role: string, permissions: Record<string, boolean> | null = null) => ({
  id: 1,
  role,
  permissions,
  isActive: true,
});

// ── requireAuth ─────────────────────────────────────────────────────────────
describe("requireAuth", () => {
  it("calls next() when the employee row exists and is active", async () => {
    row = active("manager");
    const next = vi.fn() as NextFunction;
    await requireAuth(makeReq({ employeeId: 1 }), makeRes(), next);
    expect(next).toHaveBeenCalledOnce();
  });

  it("returns 401 when session is absent", async () => {
    const res = makeRes();
    const next = vi.fn() as NextFunction;
    await requireAuth(makeReq(undefined), res, next);
    expect(res.status as ReturnType<typeof vi.fn>).toHaveBeenCalledWith(401);
    expect(next).not.toHaveBeenCalled();
  });

  it("returns 401 when employeeId is 0 (falsy)", async () => {
    const res = makeRes();
    await requireAuth(makeReq({ employeeId: 0 }), res, vi.fn() as NextFunction);
    expect(res.status as ReturnType<typeof vi.fn>).toHaveBeenCalledWith(401);
  });

  it("returns 401 when employeeId is null", async () => {
    const res = makeRes();
    await requireAuth(makeReq({ employeeId: null }), res, vi.fn() as NextFunction);
    expect(res.status as ReturnType<typeof vi.fn>).toHaveBeenCalledWith(401);
  });

  it("returns 401 when the employee row is gone (deleted account)", async () => {
    row = null;
    const res = makeRes();
    const next = vi.fn() as NextFunction;
    await requireAuth(makeReq({ employeeId: 1 }), res, next);
    expect(res.status as ReturnType<typeof vi.fn>).toHaveBeenCalledWith(401);
    expect(next).not.toHaveBeenCalled();
  });

  it("returns 401 as soon as the employee is disabled", async () => {
    // A disabled employee used to keep the few requireAuth-only routes until the
    // session cookie expired.
    row = { id: 1, role: "manager", permissions: null, isActive: false };
    const res = makeRes();
    const next = vi.fn() as NextFunction;
    await requireAuth(makeReq({ employeeId: 1 }), res, next);
    expect(res.status as ReturnType<typeof vi.fn>).toHaveBeenCalledWith(401);
    expect(next).not.toHaveBeenCalled();
  });

  it("refreshes the session's cached role from the row", async () => {
    row = active("purchasing");
    const req = makeReq({ employeeId: 1, role: "admin" });
    await requireAuth(req, makeRes(), vi.fn() as NextFunction);
    expect((req as Request & { session?: { role?: string } }).session?.role).toBe("purchasing");
  });
});

// ── requireRole ─────────────────────────────────────────────────────────────
describe("requireRole", () => {
  it("calls next() when the row's role matches", async () => {
    row = active("admin");
    const next = vi.fn() as NextFunction;
    await requireRole("admin")(makeReq({ employeeId: 1, role: "admin" }), makeRes(), next);
    expect(next).toHaveBeenCalledOnce();
  });

  it("calls next() when the role is one of several allowed", async () => {
    row = active("manager");
    const next = vi.fn() as NextFunction;
    await requireRole("admin", "manager", "finance")(
      makeReq({ employeeId: 1, role: "manager" }),
      makeRes(),
      next,
    );
    expect(next).toHaveBeenCalledOnce();
  });

  it("returns 403 when the role does not match", async () => {
    row = active("data_entry");
    const res = makeRes();
    const next = vi.fn() as NextFunction;
    await requireRole("admin")(makeReq({ employeeId: 1, role: "data_entry" }), res, next);
    expect(res.status as ReturnType<typeof vi.fn>).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });

  it("ignores a stale admin role in the session (demotion applies immediately)", async () => {
    // The session still says admin; the row says data_entry.
    row = active("data_entry");
    const res = makeRes();
    const next = vi.fn() as NextFunction;
    await requireRole("admin")(makeReq({ employeeId: 1, role: "admin" }), res, next);
    expect(res.status as ReturnType<typeof vi.fn>).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });

  it("honours a promotion in the row even when the session still says data_entry", async () => {
    row = active("manager");
    const next = vi.fn() as NextFunction;
    await requireRole("manager")(makeReq({ employeeId: 1, role: "data_entry" }), makeRes(), next);
    expect(next).toHaveBeenCalledOnce();
  });

  it("returns 403 when the row's role is not in the allowed list", async () => {
    row = active("viewer");
    const res = makeRes();
    await requireRole("admin")(makeReq({ employeeId: 1 }), res, vi.fn() as NextFunction);
    expect(res.status as ReturnType<typeof vi.fn>).toHaveBeenCalledWith(403);
  });

  it("returns 401 when not authenticated at all", async () => {
    const res = makeRes();
    const next = vi.fn() as NextFunction;
    await requireRole("admin")(makeReq(undefined), res, next);
    expect(res.status as ReturnType<typeof vi.fn>).toHaveBeenCalledWith(401);
    expect(next).not.toHaveBeenCalled();
  });

  it("returns 401 when the employee is disabled", async () => {
    row = { id: 1, role: "admin", permissions: null, isActive: false };
    const res = makeRes();
    await requireRole("admin")(
      makeReq({ employeeId: 1, role: "admin" }),
      res,
      vi.fn() as NextFunction,
    );
    expect(res.status as ReturnType<typeof vi.fn>).toHaveBeenCalledWith(401);
  });

  it("is case-sensitive — viewer != Viewer", async () => {
    row = active("viewer");
    const res = makeRes();
    await requireRole("Viewer")(
      makeReq({ employeeId: 1, role: "viewer" }),
      res,
      vi.fn() as NextFunction,
    );
    expect(res.status as ReturnType<typeof vi.fn>).toHaveBeenCalledWith(403);
  });
});
