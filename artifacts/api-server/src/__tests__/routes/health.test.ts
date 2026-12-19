import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";
import express from "express";
import request from "supertest";
import {
  BOOT_INCOMPLETE_MESSAGE,
  markBootComplete,
  markBootFailed,
  resetBootState,
} from "../../shared/boot-state";

// ── Mock side-effectful modules before any import of the router ───────────
vi.mock("../../shared/email", () => ({
  verifyEmailConnection: vi.fn().mockResolvedValue({ ok: true }),
  sendRfqEmail: vi.fn().mockResolvedValue({ ok: true }),
  sendOfferConfirmation: vi.fn().mockResolvedValue({ ok: true }),
}));

vi.mock("../../middlewares/auth", () => ({
  requireAuth: (_req: any, _res: any, next: any) => next(),
  requireAdmin: (_req: any, _res: any, next: any) => next(),
}));

// ── Build a minimal test app with only the health router ──────────────────
let testApp: express.Express;

beforeAll(async () => {
  const { default: healthRouter } = await import("../../routes/health");
  testApp = express();
  testApp.use(express.json());
  testApp.use("/api", healthRouter);
});

describe("GET /api/healthz", () => {
  beforeEach(() => {
    resetBootState();
    markBootComplete(new Date("2026-12-19T19:05:00.000Z"));
  });

  it("responds 200 with { status: 'ok' } once the boot chain finished", async () => {
    const res = await request(testApp).get("/api/healthz");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: "ok", boot_complete: true });
    expect(res.body.boot_completed_at).toBe("2026-12-19T19:05:00.000Z");
  });

  it("returns JSON content-type", async () => {
    const res = await request(testApp).get("/api/healthz");
    expect(res.headers["content-type"]).toMatch(/application\/json/);
  });

  // The 2026-12-19 outage: initDb threw, the chain was abandoned, and the server
  // listened anyway. A health check that says 200 through that is worse than no
  // health check at all, so an unfinished boot must answer 503 and say why.
  it("answers 503 with the boot-incomplete sentence while initDb has not finished", async () => {
    resetBootState();
    const res = await request(testApp).get("/api/healthz");
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({
      status: "boot_incomplete",
      boot_complete: false,
      boot_failed: false,
      error: BOOT_INCOMPLETE_MESSAGE,
    });
  });

  it("answers 503 and carries the failure reason when initDb threw", async () => {
    resetBootState();
    markBootFailed(new Error("more than one row returned by a subquery used as an expression"));
    const res = await request(testApp).get("/api/healthz");
    expect(res.status).toBe(503);
    expect(res.body.boot_failed).toBe(true);
    expect(res.body.boot_error).toContain("more than one row");
  });
});

describe("GET /api/healthz/email", () => {
  it("responds 200 when SMTP connection succeeds", async () => {
    const res = await request(testApp).get("/api/healthz/email");
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty("connected", true);
  });

  it("includes smtp_host and smtp_pass_set fields", async () => {
    const res = await request(testApp).get("/api/healthz/email");
    expect(res.body).toHaveProperty("smtp_host");
    expect(res.body).toHaveProperty("smtp_pass_set");
  });

  it("responds 500 when SMTP connection fails", async () => {
    const { verifyEmailConnection } = await import("../../shared/email");
    vi.mocked(verifyEmailConnection).mockResolvedValueOnce({
      ok: false,
      error: "Connection refused",
    });
    const res = await request(testApp).get("/api/healthz/email");
    expect(res.status).toBe(500);
    expect(res.body.connected).toBe(false);
    expect(res.body.error).toBe("Connection refused");
  });
});
