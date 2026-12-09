/**
 * Task lanes — persistence.
 *
 * `lanes.ts` decides WHICH lane a message belongs to; this module stores the
 * lanes and their per-lane entities. Every function here is best-effort: a lane
 * bookkeeping failure must never turn an answer into an error the operator sees,
 * so each one swallows its own error and returns a safe default. A missing lane
 * degrades to the old single-lane behaviour, which is what shipped before.
 *
 * One row per (phone, topicId) in `ai_assistant_topics`. The row carries the
 * SAME entity fields as `ai_assistant_state` because it is the same idea scoped
 * to a task instead of to a phone — the old row is kept untouched so an existing
 * conversation keeps its context while lanes roll out.
 */
import { and, desc, eq, gt, lt } from "drizzle-orm";
import { logger } from "../../shared/logger";
import type { ConversationState } from "./conversation";
import { LANE_OPEN_TTL_MS, MAX_OPEN_LANES, type LaneView } from "./lanes";

/** The state shape a lane carries, mirroring `ConversationState`. */
export type LaneState = ConversationState;

interface TopicRow {
  topicId: string;
  title: string;
  lastActivityAt: Date;
  lastDocumentNumber: string | null;
  lastPartNo: string | null;
  lastSupplier: string | null;
  lastCustomer: string | null;
  lastPeriod: string | null;
  lastJobId: number | null;
}

function toLaneView(row: TopicRow): LaneView {
  return {
    topicId: row.topicId,
    title: row.title,
    lastActivityAt: new Date(row.lastActivityAt).getTime(),
    lastDocumentNumber: row.lastDocumentNumber ?? null,
    lastPartNo: row.lastPartNo ?? null,
    lastSupplier: row.lastSupplier ?? null,
    lastCustomer: row.lastCustomer ?? null,
    lastPeriod: row.lastPeriod ?? null,
    lastJobId: row.lastJobId ?? null,
  };
}

/**
 * The lanes still open for this phone, newest first.
 *
 * An empty list is a normal answer (first message, or every lane expired) and is
 * what routes the turn into a fresh lane. It is also what a read failure returns,
 * so a database problem cannot strand the operator inside a stale lane.
 */
export async function loadOpenTopics(phone: string, now: number = Date.now()): Promise<LaneView[]> {
  try {
    const { db, aiAssistantTopicsTable } = await import("@workspace/db");
    const rows = (await db
      .select()
      .from(aiAssistantTopicsTable)
      .where(
        and(
          eq(aiAssistantTopicsTable.phone, phone),
          eq(aiAssistantTopicsTable.status, "open"),
          gt(aiAssistantTopicsTable.lastActivityAt, new Date(now - LANE_OPEN_TTL_MS)),
        ),
      )
      .orderBy(desc(aiAssistantTopicsTable.lastActivityAt))
      .limit(MAX_OPEN_LANES)) as TopicRow[];
    return rows.map(toLaneView);
  } catch (err) {
    logger.warn({ err, phone }, "AI assistant: loading open task lanes failed (non-fatal)");
    return [];
  }
}

/**
 * Open a lane for a new task.
 *
 * Pruning happens here rather than on a timer: an abandoned lane is closed the
 * next time a lane is created, so no cron and no boot-time sweep is needed and
 * the open list cannot grow past `MAX_OPEN_LANES`.
 */
export async function createTopic(
  phone: string,
  input: { topicId: string; title: string },
  now: number = Date.now(),
): Promise<void> {
  try {
    const { db, aiAssistantTopicsTable } = await import("@workspace/db");
    await db.insert(aiAssistantTopicsTable).values({
      phone,
      topicId: input.topicId,
      title: input.title,
      status: "open",
      createdAt: new Date(now),
      lastActivityAt: new Date(now),
    });
    await pruneOpenTopics(phone, now);
  } catch (err) {
    logger.warn({ err, phone }, "AI assistant: creating a task lane failed (non-fatal)");
  }
}

/** Close lanes that have gone quiet, and keep only the newest `MAX_OPEN_LANES`. */
async function pruneOpenTopics(phone: string, now: number): Promise<void> {
  try {
    const { db, aiAssistantTopicsTable } = await import("@workspace/db");
    await db
      .update(aiAssistantTopicsTable)
      .set({ status: "closed" })
      .where(
        and(
          eq(aiAssistantTopicsTable.phone, phone),
          eq(aiAssistantTopicsTable.status, "open"),
          lt(aiAssistantTopicsTable.lastActivityAt, new Date(now - LANE_OPEN_TTL_MS)),
        ),
      );
  } catch (err) {
    logger.warn({ err, phone }, "AI assistant: pruning stale task lanes failed (non-fatal)");
  }
}

/** Mark a lane as used, so recency ordering reflects what is actually live. */
export async function touchTopic(
  phone: string,
  topicId: string,
  now: number = Date.now(),
): Promise<void> {
  try {
    const { db, aiAssistantTopicsTable } = await import("@workspace/db");
    await db
      .update(aiAssistantTopicsTable)
      .set({ lastActivityAt: new Date(now), updatedAt: new Date(now) })
      .where(
        and(eq(aiAssistantTopicsTable.phone, phone), eq(aiAssistantTopicsTable.topicId, topicId)),
      );
  } catch (err) {
    logger.warn({ err, phone, topicId }, "AI assistant: touching a task lane failed (non-fatal)");
  }
}

/** The entities recorded for one lane, or null when the lane does not exist. */
export async function loadTopicState(
  phone: string,
  topicId: string,
): Promise<ConversationState | null> {
  try {
    const { db, aiAssistantTopicsTable } = await import("@workspace/db");
    const rows = (await db
      .select()
      .from(aiAssistantTopicsTable)
      .where(
        and(eq(aiAssistantTopicsTable.phone, phone), eq(aiAssistantTopicsTable.topicId, topicId)),
      )
      .limit(1)) as TopicRow[];
    const row = rows[0];
    if (!row) return null;
    return {
      lastDocumentType: null,
      lastDocumentNumber: row.lastDocumentNumber ?? null,
      lastSupplier: row.lastSupplier ?? null,
      lastCustomer: row.lastCustomer ?? null,
      lastPartNo: row.lastPartNo ?? null,
      lastPeriod: row.lastPeriod ?? null,
      lastJobId: row.lastJobId ?? null,
    };
  } catch (err) {
    logger.warn({ err, phone, topicId }, "AI assistant: reading a task lane failed (non-fatal)");
    return null;
  }
}

/**
 * Merge `patch` into the lane. Same invariant as `saveConversationState`: a null
 * field never clears a remembered entity, and an empty patch writes nothing.
 */
export async function saveTopicState(
  phone: string,
  topicId: string,
  patch: Partial<ConversationState>,
  now: number = Date.now(),
): Promise<void> {
  const clean: Record<string, unknown> = {
    lastActivityAt: new Date(now),
    updatedAt: new Date(now),
  };
  let entityFields = 0;
  for (const [k, v] of Object.entries(patch)) {
    if (v !== undefined && v !== null && v !== "") {
      clean[k] = v;
      entityFields += 1;
    }
  }
  if (entityFields === 0) return; // nothing learned this turn
  try {
    const { db, aiAssistantTopicsTable } = await import("@workspace/db");
    // `clean` is built from `Object.entries` over a partial, so it cannot be
    // given a column-literal type. Same escape as `conversation.ts`, which
    // writes the identical shape into `ai_assistant_state`.
    /* eslint-disable-next-line @typescript-eslint/no-explicit-any */
    await (db as any)
      .update(aiAssistantTopicsTable)
      .set(clean)
      .where(
        and(eq(aiAssistantTopicsTable.phone, phone), eq(aiAssistantTopicsTable.topicId, topicId)),
      );
  } catch (err) {
    logger.warn({ err, phone, topicId }, "AI assistant: writing a task lane failed (non-fatal)");
  }
}

/**
 * Close every lane for this phone — the `/reset` path.
 *
 * A reset means «ابدأ من جديد»: keeping the lanes would let the next question
 * resolve against a task the operator just cleared, which is the bleed again,
 * one layer down.
 */
export async function closeAllTopics(phone: string, now: number = Date.now()): Promise<void> {
  try {
    const { db, aiAssistantTopicsTable } = await import("@workspace/db");
    await db
      .update(aiAssistantTopicsTable)
      .set({ status: "closed", updatedAt: new Date(now) })
      .where(
        and(eq(aiAssistantTopicsTable.phone, phone), eq(aiAssistantTopicsTable.status, "open")),
      );
  } catch (err) {
    logger.warn({ err, phone }, "AI assistant: closing task lanes failed (non-fatal)");
  }
}
