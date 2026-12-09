/**
 * Interactive WhatsApp UI for the assistant — tappable choices, only when the
 * answer genuinely depends on one.
 *
 * The assistant answers in text. Some answers depend on a choice only the
 * operator can make («أي مورد تقصد؟», «أي فترة؟», «أي أمر شراء؟»). Typing that
 * choice is slower and mis-typed more often than tapping it, and a mis-typed
 * answer sends the agent down the wrong path — the recorded «بند مختلف تمامًا»
 * class of failure.
 *
 * A terminal agent gets this control from a blocking prompt (`input(...)`); a
 * chat product has no stdin, so the question is sent as a message and the answer
 * arrives later as its own webhook. The control concept (the agent asks, then
 * waits for a human answer) is identical; the transport is WhatsApp interactive
 * messages.
 *
 * Deliberately NARROW: a question the agent genuinely needs answered, never a
 * menu bolted onto every reply. `ask_user` is the only producer, and the prompt
 * states when it may be used.
 */
import { randomBytes } from "node:crypto";
import { logger } from "../../shared/logger";

/** WhatsApp reply buttons: at most 3. */
export const MAX_BUTTONS = 3;
/** WhatsApp list messages: at most 10 rows. */
export const MAX_LIST_ROWS = 10;
/** Reply-button titles are hard-capped by Meta at 20 characters. */
export const BUTTON_TITLE_MAX = 20;
/** List-row titles are capped at 24; descriptions at 72. */
export const ROW_TITLE_MAX = 24;
export const ROW_DESCRIPTION_MAX = 72;
/** Interactive body text is capped at 1024 characters. */
export const BODY_MAX = 1024;
/**
 * How long a question stays answerable. Long enough to read the question and
 * pick a customer from a list; short enough that a tap on a stale message does
 * not answer a question the conversation has moved past.
 */
export const PENDING_TTL_MS = 30 * 60 * 1000;

export interface UiOption {
  label: string;
  description?: string;
}

export interface UiRequest {
  /** Opaque id embedded in the button payload. */
  id: string;
  body: string;
  options: UiOption[];
  /**
   * What a tap MEANS.
   *
   * `question` (default): the answer depends on the choice, so the chips replace
   * the reply and a tap answers the question. `suggest`: the reply already
   * stands, the chips only offer what to do next, and a tap is the operator's
   * next request — sent as the request itself, not as an answer to a question.
   */
  kind?: "question" | "suggest";
}

export interface PendingQuestion {
  id: string;
  phone: string;
  body: string;
  options: UiOption[];
  expiresAt: Date;
  /** Persisted so a tap is read correctly even after a deploy. */
  kind: "question" | "suggest";
}

export type PendingStatus = "ok" | "used" | "expired" | "unknown";

export interface PendingResolution {
  status: PendingStatus;
  question?: PendingQuestion;
}

const PAYLOAD_PREFIX = "aiopt:";

/** A short, URL- and payload-safe id. Collisions are handled by the PK. */
export function newQuestionId(): string {
  return randomBytes(6).toString("hex");
}

function clean(value: unknown): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

function truncate(value: string, max: number): string {
  if (value.length <= max) return value;
  // Never cut mid-way into a lone surrogate pair.
  const cut = value.slice(0, Math.max(0, max - 1));
  return `${cut.replace(/[\uD800-\uDBFF]$/, "")}…`;
}

/**
 * Accepts the two shapes a model naturally produces — `["أ", "ب"]` and
 * `[{ label, description }]` — and returns a clean, de-duplicated list.
 *
 * Order is preserved because the index IS the payload: reordering here would
 * silently change which option a tap means.
 */
export function normalizeOptions(raw: unknown): UiOption[] {
  if (!Array.isArray(raw)) return [];
  const out: UiOption[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    const label = clean(typeof entry === "string" ? entry : (entry as UiOption | null)?.label);
    if (!label) continue;
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const description = clean((entry as UiOption | null)?.description);
    out.push({
      label: truncate(label, ROW_TITLE_MAX),
      ...(description ? { description: truncate(description, ROW_DESCRIPTION_MAX) } : {}),
    });
    if (out.length >= MAX_LIST_ROWS) break;
  }
  return out;
}

/**
 * Validates a model-supplied request. Returns null when it is not a real
 * question — fewer than two options is not a choice, and an empty body gives
 * the operator nothing to answer.
 */
export function normalizeUiRequest(
  input: { body?: unknown; options?: unknown },
  id: string = newQuestionId(),
): UiRequest | null {
  const body = truncate(clean(input.body), BODY_MAX);
  const options = normalizeOptions(input.options);
  if (!body || options.length < 2) return null;
  return { id, body, options };
}

/** The lead-in line above a set of suggested next steps. */
export const NEXT_STEPS_LEAD = "الخطوة التالية";

/**
 * Builds a "what next?" set of chips.
 *
 * Deliberately separate from `normalizeUiRequest`: a suggestion is not a
 * question, so ONE step is already useful ("اعمل PDF") and the body is a fixed
 * lead-in rather than a question the model has to invent. What it must not
 * become is a menu on every reply — the prompt owns that rule.
 */
export function normalizeSuggestionRequest(
  input: { lead?: unknown; steps?: unknown },
  id: string = newQuestionId(),
): UiRequest | null {
  const steps = normalizeOptions(input.steps);
  if (steps.length === 0) return null;
  const lead = truncate(clean(input.lead), BODY_MAX);
  return { id, body: lead || NEXT_STEPS_LEAD, options: steps, kind: "suggest" };
}

/** WhatsApp allows 3 reply buttons; more than that needs a list message. */
export function uiKind(options: UiOption[]): "buttons" | "list" {
  return options.length <= MAX_BUTTONS ? "buttons" : "list";
}

/** The id a button carries back. Index-based: stable and short. */
export function buildOptionPayload(questionId: string, index: number): string {
  return `${PAYLOAD_PREFIX}${questionId}:${index}`;
}

/** Parses a tapped payload; null when it is not ours. */
export function parseOptionPayload(
  payload: string | null | undefined,
): { questionId: string; index: number } | null {
  if (!payload || !payload.startsWith(PAYLOAD_PREFIX)) return null;
  const rest = payload.slice(PAYLOAD_PREFIX.length);
  const sep = rest.lastIndexOf(":");
  if (sep <= 0) return null;
  const questionId = rest.slice(0, sep);
  const index = Number(rest.slice(sep + 1));
  if (!questionId || !Number.isInteger(index) || index < 0) return null;
  return { questionId, index };
}

/** The plain-text fallback: read-only mode, or a persistence failure. */
export function renderOptionsAsText(request: UiRequest): string {
  const lines = request.options.map((o, i) => `${i + 1}. ${o.label}`);
  return `${request.body}\n\n${lines.join("\n")}`;
}

// ─── Persistence ────────────────────────────────────────────────────────────
// The answer arrives as a SEPARATE webhook, possibly after a deploy replaced
// the process, so the question cannot live in memory. A tap that finds nothing
// would produce silence — the failure mode this module keeps removing.

function rowToQuestion(row: {
  id: string;
  phone: string;
  body: string;
  options: unknown;
  expiresAt: Date;
  kind?: string | null;
}): PendingQuestion {
  return {
    id: row.id,
    phone: row.phone,
    body: row.body,
    options: normalizeOptions(row.options),
    expiresAt: row.expiresAt,
    kind: row.kind === "suggest" ? "suggest" : "question",
  };
}

/**
 * Stores the question. Throws on failure so the caller can degrade to plain
 * text — a button whose answer cannot be resolved is worse than no button.
 */
export async function createPendingQuestion(
  phone: string,
  request: UiRequest,
  now: number = Date.now(),
): Promise<void> {
  const { db, aiAssistantPendingQuestionsTable } = await import("@workspace/db");
  await db.insert(aiAssistantPendingQuestionsTable).values({
    id: request.id,
    phone,
    body: request.body,
    options: request.options,
    kind: request.kind ?? "question",
    expiresAt: new Date(now + PENDING_TTL_MS),
  });
}

/**
 * Claims the question for this answer, atomically.
 *
 * `usedAt` is set in the SAME statement that reads it, so two taps (or a
 * webhook Meta redelivered because our ack was slow) cannot both resolve it and
 * run the agent twice. The status is what lets the caller distinguish a
 * redelivery (stay silent) from a genuinely stale tap (tell the operator).
 */
export async function resolvePendingQuestion(
  phone: string,
  questionId: string,
  now: number = Date.now(),
): Promise<PendingResolution> {
  const { db, aiAssistantPendingQuestionsTable } = await import("@workspace/db");
  const { and, eq, isNull, gt } = await import("drizzle-orm");

  try {
    const claimed = await db
      .update(aiAssistantPendingQuestionsTable)
      .set({ usedAt: new Date(now) })
      .where(
        and(
          eq(aiAssistantPendingQuestionsTable.id, questionId),
          eq(aiAssistantPendingQuestionsTable.phone, phone),
          isNull(aiAssistantPendingQuestionsTable.usedAt),
          gt(aiAssistantPendingQuestionsTable.expiresAt, new Date(now)),
        ),
      )
      .returning();
    if (claimed.length > 0) return { status: "ok", question: rowToQuestion(claimed[0]) };

    const [row] = await db
      .select()
      .from(aiAssistantPendingQuestionsTable)
      .where(
        and(
          eq(aiAssistantPendingQuestionsTable.id, questionId),
          eq(aiAssistantPendingQuestionsTable.phone, phone),
        ),
      )
      .limit(1);
    if (!row) return { status: "unknown" };
    if (row.usedAt) return { status: "used" };
    return { status: "expired" };
  } catch (err) {
    logger.warn({ err, phone }, "AI assistant: resolving a pending question failed");
    return { status: "unknown" };
  }
}
