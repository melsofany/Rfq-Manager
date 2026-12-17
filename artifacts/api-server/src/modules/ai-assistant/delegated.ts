/**
 * Delegated model calls.
 *
 * The app can hand a single model request to an external worker instead of
 * calling a provider itself: the request is written to `ai_model_requests`, the
 * worker is notified immediately, and the app polls `ai_model_answers` for the
 * reply. The worker posts the answer to `POST /api/ai/delegated/answer` with a
 * bearer token.
 *
 * What does NOT move: the tool loop. A delegated answer may contain tool calls,
 * and the app executes them exactly as it executes a provider's tool calls
 * today, so the tools, their permissions and their side effects stay inside the
 * app. The worker only computes what the model would have computed.
 *
 * Everything here is inert unless `AI_DELEGATE_MODE=on`. With the flag off
 * (the default) `chatCompletion` never imports this module's runtime path, and
 * the app behaves exactly as before.
 *
 * Env:
 *   AI_DELEGATE_MODE          off | shadow | on   (default off)
 *   AI_DELEGATE_TOKEN         bearer token the worker must present
 *   AI_DELEGATE_NOTIFY_TO     mailbox that receives the "job waiting" notice
 *   AI_DELEGATE_WAIT_MS       how long one request waits for its answer (default 90s)
 *   AI_DELEGATE_POLL_MS       answer polling interval (default 500ms)
 *   AI_DELEGATE_RUN_BUDGET_MS run budget while delegating (default 900s)
 */
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { sql } from "drizzle-orm";
import { db } from "@workspace/db";
import { logger } from "../../shared/logger";
import { sendAlertEmail } from "../../shared/email";
import type { ChatMessage, ToolCall, ToolDefinition } from "./llm";

export type DelegateMode = "off" | "shadow" | "on";

/** The configured mode. Anything unrecognised is `off`, never a silent `on`. */
export function delegateMode(): DelegateMode {
  const raw = (process.env.AI_DELEGATE_MODE ?? "off").trim().toLowerCase();
  return raw === "on" || raw === "shadow" ? raw : "off";
}

/** True when a model request must be handed to the worker. */
export function isDelegating(): boolean {
  return delegateMode() === "on";
}

export function delegateWaitMs(): number {
  const n = Number(process.env.AI_DELEGATE_WAIT_MS);
  return Number.isFinite(n) && n > 0 ? n : 90_000;
}

export function delegatePollMs(): number {
  const n = Number(process.env.AI_DELEGATE_POLL_MS);
  return Number.isFinite(n) && n >= 100 ? n : 500;
}

/** The run budget a delegated turn may use, so several hops fit in one turn. */
export function delegatedRunBudgetMs(fallback: number): number {
  if (!isDelegating()) return fallback;
  const n = Number(process.env.AI_DELEGATE_RUN_BUDGET_MS);
  return Number.isFinite(n) && n > 0 ? n : 900_000;
}

export function delegateToken(): string | null {
  const t = process.env.AI_DELEGATE_TOKEN?.trim();
  return t ? t : null;
}

export function delegateNotifyTo(): string | null {
  const t = process.env.AI_DELEGATE_NOTIFY_TO?.trim();
  return t ? t : null;
}

/** Constant-time token check. A missing configured token never matches. */
export function tokenMatches(presented: string | null | undefined): boolean {
  const expected = delegateToken();
  if (!expected || !presented) return false;
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * Tools the worker may ask the app to run.
 *
 * The worker is READ-ONLY: it may read email and the database and nothing else.
 * Anything that deletes, writes, inserts, updates, sends a message, generates a
 * file or changes state is absent on purpose, and the endpoint refuses and logs
 * any tool call that is not on this list. An allowlist rather than a denylist,
 * because a tool added to the registry later must not become callable here by
 * default.
 */
export const DELEGATE_READONLY_TOOLS: ReadonlySet<string> = new Set([
  // database reads
  "search_database",
  "run_readonly_query",
  "count_database",
  "describe_schema",
  "aggregate_po_items",
  "aggregate_customer_po_items",
  "compare_supplier_quotes",
  "find_missing_records",
  "detect_duplicates",
  "lookup_document",
  // email reads
  "list_mailboxes",
  "read_email",
  "search_emails",
  "search_sent_emails",
  "get_email_attachment",
  // business reads
  "get_latest_supplier_price",
  "get_open_supplier_invoices",
  "get_overdue_deliveries",
  "get_purchase_order_status",
  "get_supplier_performance",
  "get_unfulfilled_orders",
  "supplier_overview",
  "system_overview",
  "job_status",
  "recall_memory",
]);

/**
 * The outbox tables, created on first use.
 *
 * Created here rather than at boot so the change touches one module: a flag
 * that is off costs nothing, and the first delegated request pays for two
 * idempotent CREATE TABLE IF NOT EXISTS statements once per process.
 */
let tablesReady: Promise<void> | null = null;

function ensureTables(): Promise<void> {
  if (!tablesReady) {
    tablesReady = (async () => {
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS ai_model_requests (
          id UUID PRIMARY KEY,
          kind TEXT NOT NULL,
          model TEXT,
          messages JSONB NOT NULL,
          tools JSONB,
          tool_choice TEXT,
          deadline_at TIMESTAMPTZ NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending',
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          token_hash TEXT,
          request_key TEXT
        )
      `);
      await db.execute(sql`
        ALTER TABLE ai_model_requests ADD COLUMN IF NOT EXISTS token_hash TEXT
      `);
      await db.execute(sql`
        ALTER TABLE ai_model_requests ADD COLUMN IF NOT EXISTS request_key TEXT
      `);
      await db.execute(sql`
        CREATE INDEX IF NOT EXISTS ai_model_requests_pending_key
          ON ai_model_requests (request_key)
          WHERE status = 'pending'
      `);
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS ai_model_answers (
          request_id UUID PRIMARY KEY REFERENCES ai_model_requests(id) ON DELETE CASCADE,
          content TEXT,
          tool_calls JSONB NOT NULL DEFAULT '[]'::jsonb,
          answered_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
    })().catch((err) => {
      tablesReady = null;
      throw err;
    });
  }
  return tablesReady;
}

export interface DelegatedAnswer {
  content: string | null;
  toolCalls: ToolCall[];
}

export interface EnqueueInput {
  kind: string;
  /** False in shadow mode: enqueue and log, never page anyone. */
  notify?: boolean;
  model: string;
  messages: ChatMessage[];
  tools?: ToolDefinition[];
  toolChoice?: "auto" | "none";
  waitMs: number;
}

/**
 * Identity of one logical completion: the same prompt, model and kind asked
 * twice is the same request, and must not become two rows or two emails.
 */
function requestKey(input: EnqueueInput): string {
  return createHash("sha256")
    .update(input.kind)
    .update("|")
    .update(input.model)
    .update("|")
    .update(JSON.stringify(input.messages))
    .digest("hex");
}

/**
 * Write the request and notify the worker in the same breath: the notice goes
 * out as soon as the row exists, never on a timer and never batched.
 *
 * A request identical to one already pending is coalesced onto it: no second
 * row, no second notice. Shadow mode passes `notify: false` and only records.
 */
export async function enqueueModelRequest(input: EnqueueInput): Promise<string> {
  await ensureTables();
  const key = requestKey(input);
  const pending = firstRow(
    await db.execute(sql`
      SELECT id FROM ai_model_requests
      WHERE request_key = ${key} AND status = 'pending' AND deadline_at > NOW()
      ORDER BY created_at DESC LIMIT 1
    `),
  );
  if (pending) {
    logger.info(
      { requestId: String(pending.id), kind: input.kind },
      "delegated model: request coalesced onto a pending one",
    );
    return String(pending.id);
  }
  const id = randomUUID();
  const requestToken = newRequestToken();
  const deadline = new Date(Date.now() + Math.max(1_000, input.waitMs)).toISOString();
  await db.execute(sql`
    INSERT INTO ai_model_requests
      (id, kind, model, messages, tools, tool_choice, deadline_at, status, token_hash, request_key)
    VALUES (
      ${id},
      ${input.kind},
      ${input.model},
      ${JSON.stringify(input.messages)}::jsonb,
      ${input.tools && input.tools.length ? JSON.stringify(input.tools) : null}::jsonb,
      ${input.toolChoice ?? "auto"},
      ${deadline},
      'pending',
      ${hashToken(requestToken)},
      ${key}
    )
  `);
  logger.info({ requestId: id, kind: input.kind, deadline }, "delegated model: request enqueued");
  if (input.notify !== false) notifyWorker(id, input.kind, requestToken);
  return id;
}

/**
 * Tell the worker a request is waiting. Best effort: a failed notice must not
 * fail the request, because the worker also polls the table.
 */
function notifyWorker(id: string, kind: string, requestToken: string): void {
  const to = delegateNotifyTo();
  if (!to) {
    logger.warn({ requestId: id, kind }, "delegated model: no AI_DELEGATE_NOTIFY_TO set");
    return;
  }
  void sendAlertEmail({
    to,
    subject: `[RFQ] model request waiting: ${kind} ${id.slice(0, 8)}`,
    body:
      `A model request is waiting for the worker.\n\n` +
      `request_id: ${id}\n` +
      `kind: ${kind}\n` +
      `token: ${requestToken}\n\n` +
      `Send the token as "Authorization: Bearer <token>". It works for this request ` +
      `only, once, and until the deadline.\n` +
      `GET /api/ai/delegated/request/${id} returns the prompt.\n` +
      `POST /api/ai/delegated/answer with request_id, content and tool_calls returns the answer.`,
  }).catch((err) => logger.warn({ err, requestId: id }, "delegated model: notice failed"));
}

/** Pull one row out of a drizzle execute result, whichever shape it arrives in. */
function firstRow(result: unknown): Record<string, unknown> | null {
  if (Array.isArray(result)) return (result[0] as Record<string, unknown>) ?? null;
  const rows = (result as { rows?: Record<string, unknown>[] } | null)?.rows;
  return rows?.[0] ?? null;
}

/**
 * Poll for the answer until `waitMs` runs out. Returns null on timeout, after
 * marking the request expired so a late answer is refused rather than applied.
 */
export async function waitForAnswer(id: string, waitMs: number): Promise<DelegatedAnswer | null> {
  const until = Date.now() + Math.max(0, waitMs);
  for (;;) {
    const row = firstRow(
      await db.execute(sql`
        SELECT content, tool_calls FROM ai_model_answers WHERE request_id = ${id} LIMIT 1
      `),
    );
    if (row) {
      const calls = row.tool_calls;
      return {
        content: (row.content as string | null) ?? null,
        toolCalls: Array.isArray(calls) ? (calls as ToolCall[]) : [],
      };
    }
    if (Date.now() >= until) break;
    await new Promise((resolve) => setTimeout(resolve, delegatePollMs()));
  }
  await expireRequest(id);
  return null;
}

async function expireRequest(id: string): Promise<void> {
  try {
    await db.execute(sql`
      UPDATE ai_model_requests SET status = 'expired'
      WHERE id = ${id} AND status = 'pending'
    `);
  } catch (err) {
    logger.warn({ err, requestId: id }, "delegated model: could not mark request expired");
  }
}

export interface SubmitInput {
  requestId: string;
  token: string | null;
  content: string | null;
  toolCalls: unknown;
}

export interface SubmitResult {
  ok: boolean;
  status: number;
  reason?: string;
}

/** Shape check for one tool call. Unknown tool NAMES are refused later, by the
 *  existing tool-permission layer, which already refuses an unknown tool rather
 *  than assuming it safe. */
function validToolCall(value: unknown): ToolCall | null {
  if (!value || typeof value !== "object") return null;
  const call = value as Record<string, unknown>;
  const fn = (call.function ?? null) as Record<string, unknown> | null;
  const name = typeof fn?.name === "string" ? fn.name.trim() : "";
  if (!/^[a-z0-9_]{1,64}$/i.test(name)) return null;
  const args = fn?.arguments;
  if (typeof args !== "string") return null;
  try {
    const parsed = JSON.parse(args);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  } catch {
    return null;
  }
  const id = typeof call.id === "string" && call.id.trim() ? call.id.trim() : `call_${name}`;
  return { id, type: "function", function: { name, arguments: args } };
}

/** Validate the whole tool-call payload. An invalid entry rejects the answer. */
export function parseToolCalls(value: unknown): ToolCall[] | null {
  if (value == null) return [];
  if (!Array.isArray(value)) return null;
  if (value.length > 20) return null;
  const out: ToolCall[] = [];
  for (const entry of value) {
    const call = validToolCall(entry);
    if (!call) return null;
    out.push(call);
  }
  return out;
}

/**
 * Accept an answer from the worker. Idempotent on request_id, refuses after the
 * deadline, and refuses anything whose tool calls do not parse.
 */
export async function submitAnswer(input: SubmitInput): Promise<SubmitResult> {
  await ensureTables();
  const requestId = (input.requestId ?? "").trim();
  if (!/^[0-9a-f-]{36}$/i.test(requestId)) {
    return { ok: false, status: 400, reason: "invalid request_id" };
  }
  const toolCalls = parseToolCalls(input.toolCalls);
  if (toolCalls === null) {
    return { ok: false, status: 400, reason: "invalid tool_calls" };
  }
  const refused = toolCalls.filter((call) => !DELEGATE_READONLY_TOOLS.has(call.function.name));
  if (refused.length) {
    logger.warn(
      { requestId, tools: refused.map((call) => call.function.name) },
      "delegated model: refused non-read-only tool call",
    );
    return { ok: false, status: 403, reason: "tool not allowed: the worker is read-only" };
  }
  const content = typeof input.content === "string" ? input.content : null;
  if (content === null && toolCalls.length === 0) {
    return { ok: false, status: 400, reason: "empty answer" };
  }

  const request = firstRow(
    await db.execute(sql`
      SELECT status, deadline_at, token_hash FROM ai_model_requests WHERE id = ${requestId} LIMIT 1
    `),
  );
  if (!request) return { ok: false, status: 404, reason: "unknown request" };

  // Two ways in: the long-lived bearer, or the one-time token minted for this
  // request and delivered in its notification. The one-time token authorises
  // this request_id only, and only once.
  const shared = delegateToken();
  const rowHash = request.token_hash == null ? null : String(request.token_hash);
  const viaShared = shared ? tokenMatches(input.token) : false;
  const viaRequest = rowHash && input.token ? hashToken(input.token) === rowHash : false;
  if (!shared && !rowHash) {
    return { ok: false, status: 503, reason: "delegated model is not configured" };
  }
  if (!viaShared && !viaRequest) {
    return { ok: false, status: 401, reason: "invalid token" };
  }

  const existing = firstRow(
    await db.execute(sql`SELECT 1 FROM ai_model_answers WHERE request_id = ${requestId} LIMIT 1`),
  );
  if (existing) {
    // The shared bearer is idempotent; a one-time token is spent.
    return viaShared
      ? { ok: true, status: 200 }
      : { ok: false, status: 410, reason: "already answered" };
  }

  const deadline = request.deadline_at ? new Date(String(request.deadline_at)).getTime() : 0;
  if (deadline && Date.now() > deadline) {
    await expireRequest(requestId);
    return { ok: false, status: 410, reason: "request expired" };
  }

  await db.execute(sql`
    INSERT INTO ai_model_answers (request_id, content, tool_calls)
    VALUES (${requestId}, ${content}, ${JSON.stringify(toolCalls)}::jsonb)
    ON CONFLICT (request_id) DO NOTHING
  `);
  await db.execute(sql`
    UPDATE ai_model_requests SET status = 'answered' WHERE id = ${requestId}
  `);
  logger.info({ requestId, toolCalls: toolCalls.length }, "delegated model: answer accepted");
  return { ok: true, status: 200 };
}

/** SHA-256 of a one-time request token, as stored on the request row. */
function hashToken(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

/** A fresh one-time token for one request. Returned once, never stored raw. */
function newRequestToken(): string {
  return randomUUID().replace(/-/g, "") + randomUUID().replace(/-/g, "");
}

export interface DelegatedRequestView {
  request_id: string;
  kind: string;
  model: string | null;
  messages: unknown;
  tools: unknown;
  tool_choice: string | null;
  deadline_at: string;
  status: string;
}

export interface RequestViewResult {
  status: number;
  body?: DelegatedRequestView;
  reason?: string;
}

/**
 * Read one request for the worker, so it never needs database credentials.
 *
 * Read-only: it never changes the request's status, never marks it expired and
 * never acknowledges it. An expired request is refused with 410 exactly as the
 * answer endpoint would refuse its answer.
 */
export async function getRequestForWorker(
  requestId: string,
  token: string | null,
): Promise<RequestViewResult> {
  const id = (requestId ?? "").trim();
  if (!/^[0-9a-f-]{36}$/i.test(id)) {
    return { status: 400, reason: "invalid request_id" };
  }
  await ensureTables();
  const row = firstRow(
    await db.execute(sql`
      SELECT id, kind, model, messages, tools, tool_choice, deadline_at, status, token_hash
      FROM ai_model_requests WHERE id = ${id} LIMIT 1
    `),
  );
  if (!row) return { status: 404, reason: "unknown request" };
  const shared = delegateToken();
  const rowHash = row.token_hash == null ? null : String(row.token_hash);
  const viaShared = shared ? tokenMatches(token) : false;
  const viaRequest = rowHash && token ? hashToken(token) === rowHash : false;
  if (!shared && !rowHash) {
    return { status: 503, reason: "delegated model is not configured" };
  }
  if (!viaShared && !viaRequest) {
    return { status: 401, reason: "invalid token" };
  }
  const deadline = row.deadline_at ? new Date(String(row.deadline_at)).getTime() : 0;
  if (deadline && Date.now() > deadline) {
    return { status: 410, reason: "request expired" };
  }
  return {
    status: 200,
    body: {
      request_id: String(row.id),
      kind: String(row.kind),
      model: row.model == null ? null : String(row.model),
      messages: row.messages,
      tools: row.tools ?? null,
      tool_choice: row.tool_choice == null ? null : String(row.tool_choice),
      deadline_at: new Date(String(row.deadline_at)).toISOString(),
      status: String(row.status),
    },
  };
}

/**
 * One delegated completion: enqueue, wait, and hand the result back in the shape
 * `chatCompletion` already returns. Returns null when the worker did not answer
 * in time, so the caller decides between the provider fallback and an error.
 */
export async function delegateCompletion(input: {
  model: string;
  messages: ChatMessage[];
  tools?: ToolDefinition[];
  toolChoice?: "auto" | "none";
  waitMs: number;
  kind?: string;
}): Promise<DelegatedAnswer | null> {
  const id = await enqueueModelRequest({
    kind: input.kind ?? "chat",
    model: input.model,
    messages: input.messages,
    tools: input.tools,
    toolChoice: input.toolChoice,
    waitMs: input.waitMs,
  });
  return waitForAnswer(id, input.waitMs);
}
