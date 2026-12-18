import express, { type Express, type NextFunction, type Request, type Response } from "express";
import cors from "cors";
import helmet from "helmet";
import pinoHttp from "pino-http";
import session from "express-session";
import connectPgSimple from "connect-pg-simple";
import path from "path";
import { existsSync } from "fs";
import { getPool } from "@workspace/db";
import router from "./routes";
import { getRequestForWorker, submitAnswer, tokenMatches } from "./modules/ai-assistant/delegated";
import admsRouter from "./modules/hr/adms";
import { logger } from "./shared/logger";

const app: Express = express();
const isProd = process.env.NODE_ENV === "production";

// The session secret must come from the environment in production — never
// fall back to a value committed in the repo.
const sessionSecret = process.env.SESSION_SECRET;
if (isProd && !sessionSecret) {
  throw new Error(
    "SESSION_SECRET environment variable is required in production — refusing to start with the built-in fallback.",
  );
}

// Required for Render (and any reverse-proxy host) so that Express sees
// req.secure = true for HTTPS connections forwarded by the proxy.
// Without this, express-session refuses to set the Secure cookie because
// the internal Node↔proxy connection is plain HTTP.
app.set("trust proxy", 1);

// Security headers. CSP and COEP stay disabled: the SPA loads Google Fonts
// and other cross-origin assets, so a strict policy needs a dedicated pass.
app.use(
  helmet({
    contentSecurityPolicy: {
      useDefaults: true,
      directives: {
        imgSrc: ["'self'", "data:", "blob:"],
        frameSrc: ["'self'", "blob:"],
        frameAncestors: ["'none'"],
        objectSrc: ["'none'"],
      },
    },
    crossOriginEmbedderPolicy: false,
  }),
);

app.use(
  pinoHttp({
    logger,
    serializers: {
      req(req) {
        return { id: req.id, method: req.method, url: req.url?.split("?")[0] };
      },
      res(res) {
        return { statusCode: res.statusCode };
      },
    },
  }),
);

// CORS allowlist: the SPA served by this server (Origin host == Host header),
// any origins listed in ALLOWED_ORIGINS (comma-separated), and requests with
// no Origin header (webhooks, curl). Dev stays permissive for the Vite proxy.
const allowedOrigins = (process.env.ALLOWED_ORIGINS ?? "")
  .split(",")
  .map((o) => o.trim())
  .filter(Boolean);
app.use((req, res, next) => {
  cors({
    credentials: true,
    origin(origin, cb) {
      if (!origin || !isProd) return cb(null, true);
      try {
        if (new URL(origin).host === req.get("host")) return cb(null, true);
      } catch {
        // Malformed Origin header — fall through to the allowlist check.
      }
      return cb(null, allowedOrigins.includes(origin));
    },
  })(req, res, next);
});

// Sessions persist in PostgreSQL when a database is configured (survive
// restarts, shared across instances); otherwise fall back to in-memory for
// local dev only.
let sessionStore: session.Store | undefined;
if (process.env.DATABASE_URL) {
  const PgSession = connectPgSimple(session);
  sessionStore = new PgSession({
    pool: getPool(),
    tableName: "user_sessions",
    createTableIfMissing: true,
  });
} else {
  logger.warn("DATABASE_URL not set — using in-memory sessions (lost on restart)");
}

app.use(
  session({
    store: sessionStore,
    secret: sessionSecret || "rfq-dev-secret-change-in-prod",
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      secure: isProd,
      // The SPA is same-origin; "lax" blocks cross-site POSTs carrying the
      // session cookie (CSRF mitigation) while keeping top-level navigation.
      sameSite: "lax",
      maxAge: 7 * 24 * 60 * 60 * 1000,
    },
  }),
);

// Capture the raw request body for routes that need to verify Meta's
// X-Hub-Signature-256 webhook signature (see modules/communications/routes.ts).
app.use(
  express.json({
    limit: "50mb",
    verify: (req: Request & { rawBody?: Buffer }, _res, buf) => {
      if (/^\/api\/webhook\/whatsapp\/?$/i.test(req.path)) req.rawBody = buf;
    },
  }),
);
app.use(express.urlencoded({ extended: true, limit: "50mb" }));

// Delegated model answers arrive from the external worker, not from a browser
// session, so this route authenticates with a bearer token rather than a user
// permission. It is inert unless AI_DELEGATE_MODE=on and a token is configured.
app.post("/api/ai/delegated/answer", async (req, res) => {
  const header = req.get("authorization") ?? "";
  const bearer = header.replace(/^Bearer\s+/i, "").trim();
  const token = bearer || (req.get("x-delegate-token") ?? "").trim();
  const body = (req.body ?? {}) as {
    request_id?: unknown;
    content?: unknown;
    tool_calls?: unknown;
  };
  const result = await submitAnswer({
    requestId: typeof body.request_id === "string" ? body.request_id : "",
    token: token || null,
    content: typeof body.content === "string" ? body.content : null,
    toolCalls: body.tool_calls ?? null,
  });
  res.status(result.status).json(result.ok ? { ok: true } : { error: result.reason ?? "rejected" });
});

// The worker fetches the prompt from here, so it needs no database credentials.
// Read-only and inert unless AI_DELEGATE_MODE is on and a token is configured.
app.get("/api/ai/delegated/request/:requestId", async (req, res) => {
  const header = req.get("authorization") ?? "";
  const bearer = header.replace(/^Bearer\s+/i, "").trim();
  const token = bearer || (req.get("x-delegate-token") ?? "").trim();
  const result = await getRequestForWorker(req.params.requestId, token || null);
  if (result.body) {
    res.status(result.status).json(result.body);
    return;
  }
  res.status(result.status).json({ error: result.reason ?? "rejected" });
});

// The worker reviews pending item codes. It can READ the batch and post a
// recommendation per item; it can never approve, allocate a code or change a
// status — approval stays a human click in the portal. Same bearer token as the
// other delegated endpoints.
app.get("/api/ai/delegated/item-review", async (req, res) => {
  const header = req.get("authorization") ?? "";
  const bearer = header.replace(/^Bearer\s+/i, "").trim();
  const token = bearer || (req.get("x-delegate-token") ?? "").trim();
  if (!tokenMatches(token || null)) {
    res.status(401).json({ error: "unauthorized" });
    return;
  }
  const limit = Number(req.query.limit) || 25;
  const { listPendingForWorker } = await import("./modules/rfq/item-master");
  res.json({ items: await listPendingForWorker(limit) });
});

app.post("/api/ai/delegated/item-review/notes", async (req, res) => {
  const header = req.get("authorization") ?? "";
  const bearer = header.replace(/^Bearer\s+/i, "").trim();
  const token = bearer || (req.get("x-delegate-token") ?? "").trim();
  if (!tokenMatches(token || null)) {
    res.status(401).json({ error: "unauthorized" });
    return;
  }
  const body = (req.body ?? {}) as { reviews?: unknown };
  const list = Array.isArray(body.reviews) ? body.reviews : [];
  const { recordWorkerReview } = await import("./modules/rfq/item-master");
  let stored = 0;
  for (const raw of list.slice(0, 100)) {
    const r = raw as {
      item_master_id?: unknown;
      action?: unknown;
      unspsc_code?: unknown;
      note?: unknown;
    };
    const id = Number(r.item_master_id);
    if (!Number.isFinite(id)) continue;
    const ok = await recordWorkerReview(id, {
      action: (r.action as "approve" | "pick" | "duplicate") ?? "approve",
      unspscCode: typeof r.unspsc_code === "string" ? r.unspsc_code : null,
      note: typeof r.note === "string" ? r.note : null,
    });
    if (ok) stored += 1;
  }
  res.json({ ok: true, stored });
});

app.use("/api", router);

// ZKTeco ADMS push endpoints, mounted at the ROOT.
//
// `/iclock/*` is hard-coded in the firmware — a device never sends the `/api`
// prefix — so mounting the router only under `/api` meant the device's
// handshake landed on the SPA fallback and received HTML instead of its config.
// The router is declared AFTER the global parsers because those leave
// `req.body` undefined for a Content-Type they do not match, and the router
// reads the raw tab-separated payload itself with its own `express.text`
// (`type: () => true`), so no ZKTeco body labelling can defeat it.
app.use(admsRouter);

if (process.env.NODE_ENV === "production") {
  const frontendDist = path.resolve(process.cwd(), "artifacts/rfq-portal/dist/public");
  if (existsSync(frontendDist)) {
    app.use(express.static(frontendDist));
    // Meta crawls the privacy policy URL registered on the app to review the
    // business. It is a JS-only SPA shell otherwise, so the crawler saw no
    // policy text at all. This route serves a static, readable page instead.
    app.get(["/privacy", "/privacy-policy"], (_req, res) => {
      res.sendFile(path.join(frontendDist, "privacy.html"));
    });
    app.get(/.*/, (_req, res) => {
      res.sendFile(path.join(frontendDist, "index.html"));
    });
  }
}

app.use((err: Error & { cause?: unknown }, _req: Request, res: Response, _next: NextFunction) => {
  logger.error({ err }, "Unhandled error");
  const cause =
    err.cause instanceof Error
      ? { message: err.cause.message, code: (err.cause as NodeJS.ErrnoException).code }
      : err.cause
        ? String(err.cause)
        : undefined;
  res.status(500).json({ error: err.message, cause });
});

export default app;
