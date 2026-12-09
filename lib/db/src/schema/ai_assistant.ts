import {
  pgTable,
  text,
  serial,
  timestamp,
  integer,
  boolean,
  jsonb,
  index,
} from "drizzle-orm/pg-core";
import { employeesTable } from "./employees";

// ─── AI assistant allowlist ────────────────────────────────────────────────
// The assistant is restricted to admin/manager only. Access is granted per
// phone number; a number must be on the allowlist AND belong to an active
// employee whose role is admin/manager.
export const aiAssistantUsersTable = pgTable("ai_assistant_users", {
  id: serial("id").primaryKey(),
  phone: text("phone").notNull().unique(),
  name: text("name"),
  employeeId: integer("employee_id").references(() => employeesTable.id, { onDelete: "set null" }),
  role: text("role").notNull().default("manager"),
  isActive: boolean("is_active").notNull().default(true),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

// ─── Conversation history ──────────────────────────────────────────────────
// Short rolling history per phone so the assistant has multi-turn context.
// `role` is "user" | "assistant"; `content` is the raw text; `toolCalls`
// optionally records which tools were invoked for auditability.
export const aiAssistantMessagesTable = pgTable("ai_assistant_messages", {
  id: serial("id").primaryKey(),
  phone: text("phone").notNull(),
  role: text("role").notNull(),
  content: text("content").notNull(),
  toolCalls: jsonb("tool_calls").$type<unknown>(),
  /**
   * The task lane this turn belongs to (see `ai-assistant/lanes.ts`). NULL on
   * rows written before lanes existed, and on a turn whose lane could not be
   * resolved — both fall back to the legacy per-phone history.
   */
  topicId: text("topic_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

// ─── Task lanes ────────────────────────────────────────────────────────────
// One row per task the operator has going in the same WhatsApp thread. Each lane
// owns its own entity memory, so two tasks cannot resolve each other's pronouns
// and an answer can never quote a figure from the other task.
//
// `topic_id` is an opaque short id minted by the assistant; `title` is the
// operator's own words so a lane is recognisable in a button or a prompt line.
// A lane is `open` while it can still receive messages and `closed` after it
// goes quiet (12h) or the operator resets the conversation.
export const aiAssistantTopicsTable = pgTable("ai_assistant_topics", {
  id: serial("id").primaryKey(),
  phone: text("phone").notNull(),
  topicId: text("topic_id").notNull(),
  title: text("title").notNull(),
  /** open | closed */
  status: text("status").notNull().default("open"),
  lastDocumentType: text("last_document_type"),
  lastDocumentNumber: text("last_document_number"),
  lastSupplier: text("last_supplier"),
  lastCustomer: text("last_customer"),
  lastPartNo: text("last_part_no"),
  lastPeriod: text("last_period"),
  lastJobId: integer("last_job_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  lastActivityAt: timestamp("last_activity_at", { withTimezone: true }).notNull().defaultNow(),
});

// ─── Settings (single row, key='default') ──────────────────────────────────
// Editable from the admin UI: which model/endpoint to use, the default reply
// language, and whether read-only DB access is enabled at all.
export const aiAssistantSettingsTable = pgTable("ai_assistant_settings", {
  id: serial("id").primaryKey(),
  key: text("key").notNull().default("default").unique(),
  enabled: boolean("enabled").notNull().default(true),
  model: text("model").notNull().default("gemini-3.8-flash"),
  baseUrl: text("base_url"),
  systemPrompt: text("system_prompt"),
  language: text("language").notNull().default("ar"),
  allowEmail: boolean("allow_email").notNull().default(true),
  allowDatabase: boolean("allow_database").notNull().default(true),
  // Free-form read-only SQL. Safe to default ON: the read-only guarantee is
  // enforced by the database (`BEGIN TRANSACTION READ ONLY`) and a statement
  // allowlist, not by the prompt — see `ai-assistant/query-exec.ts`.
  allowReadOnlySql: boolean("allow_read_only_sql").notNull().default(true),
  allowPdf: boolean("allow_pdf").notNull().default(true),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  readOnlyMode: boolean("read_only_mode").notNull().default(true),
  /**
   * Whether a question the assistant asks arrives as tappable buttons/a list
   * instead of numbered plain text.
   *
   * Its own switch, because it is NOT a capability: sending the operator a
   * tappable prompt changes nothing in the system, while `readOnlyMode` is the
   * assurance that the assistant changes nothing. Those two were conflated, so
   * the trial switch silently downgraded every question to plain text — the
   * operator never saw a button.
   */
  interactiveChoices: boolean("interactive_choices").notNull().default(true),
});

// ─── Long-term memory ──────────────────────────────────────────────────────
// Durable facts the assistant carries across conversations, so it "learns"
// instead of re-deriving everything every time. Modelled on the open-source
// agent-memory line of work:
//   - Mem0: extract salient facts, then CONSOLIDATE (add/update/delete/noop)
//     rather than appending duplicates — hence the unique `key` per scope.
//   - Letta/MemGPT: the agent edits its own memory through tools, and the
//     most relevant entries are injected into the prompt ("core memory").
//   - Graphiti/Zep: a fact is time-scoped (`validFrom`/`validUntil`), so a
//     superseded fact is closed rather than destroyed — we keep the history.
//
// `phone` scopes a memory to the person who taught it (''=shared/company-wide),
// `importance` (0-100) and `useCount`/`lastUsedAt` feed local retrieval scoring.
export const aiAssistantMemoriesTable = pgTable("ai_assistant_memories", {
  id: serial("id").primaryKey(),
  /** Owner scope: a canonical phone, or '' for company-wide/shared memories. */
  phone: text("phone").notNull().default(""),
  /** fact | preference | entity | rule | lesson */
  category: text("category").notNull().default("fact"),
  /** Short lookup key, unique per (phone, category) for consolidation. */
  key: text("key").notNull(),
  value: text("value").notNull(),
  /** 0-100; higher survives pruning and ranks earlier in the prompt. */
  importance: integer("importance").notNull().default(50),
  /** Who introduced it: "user" | "assistant" | "admin" | "system". */
  source: text("source").notNull().default("user"),
  /** Pinned memories are never auto-pruned and always injected. */
  pinned: boolean("pinned").notNull().default(false),
  /** When the fact became true (bi-temporal); null = unknown/from creation. */
  validFrom: timestamp("valid_from", { withTimezone: true }),
  /** When it stopped being true; null = still current. Superseding closes it. */
  validUntil: timestamp("valid_until", { withTimezone: true }),
  useCount: integer("use_count").notNull().default(0),
  lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

// ─── Conversation state (P4) ───────────────────────────────────────────────
// A small per-phone "current context" so a follow-up question understands what
// «وطب آخر سعر له؟» refers to without re-running the whole search. This is NOT
// chat history (that is `ai_assistant_messages`): it is the last entity, period
// and job the operator was talking about, refreshed on every answered turn.
export const aiAssistantStateTable = pgTable("ai_assistant_state", {
  id: serial("id").primaryKey(),
  phone: text("phone").notNull().unique(),
  /** Last document the conversation referred to. */
  lastDocumentType: text("last_document_type"),
  lastDocumentNumber: text("last_document_number"),
  /** Last supplier / customer named in the conversation. */
  lastSupplier: text("last_supplier"),
  lastCustomer: text("last_customer"),
  /** Last part referenced (feeds «آخر سعر له»). */
  lastPartNo: text("last_part_no"),
  /** Last time scope, as the operator phrased it (e.g. "2026", "آخر شهر"). */
  lastPeriod: text("last_period"),
  /** Last async job started from this conversation. */
  lastJobId: integer("last_job_id"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

// ─── Async jobs (P4/P6) ────────────────────────────────────────────────────
// Large operations (a year-long email census, hundreds of attachments, a big
// report) run as a tracked background job instead of blocking the WhatsApp
// reply. Progress is written to this row so the operator can be told where the
// job stands and a follow-up question can read its result.
export const aiAssistantJobsTable = pgTable("ai_assistant_jobs", {
  id: serial("id").primaryKey(),
  phone: text("phone").notNull(),
  /**
   * The task lane this job belongs to. A census started in one conversation must
   * not be listed, resumed or cancelled from another, so the job list and the
   * scan key are both scoped by it. NULL on rows created before lanes existed.
   */
  topicId: text("topic_id"),
  /** e.g. "email_census", "email_items", "compare_email_db". */
  kind: text("kind").notNull(),
  /** queued | running | completed | failed | cancelled */
  status: text("status").notNull().default("queued"),
  /** The original question, for the job list. */
  question: text("question"),
  /** Input parameters, JSON. */
  params: jsonb("params").$type<unknown>(),
  /** Progress counters, JSON (e.g. {scanned, matched, processed}). */
  progress: jsonb("progress").$type<unknown>(),
  /** Final result summary, JSON. */
  result: jsonb("result").$type<unknown>(),
  error: text("error"),
  /** Idempotency: a re-issued identical job resumes rather than restarts. */
  jobKey: text("job_key"),
  /**
   * How many times this job has been attempted. A job that failed on a
   * recoverable cause (an AI quota window) is REQUEUED rather than failed, and
   * this stops the retry from looping forever.
   */
  attempts: integer("attempts").notNull().default(0),
  startedAt: timestamp("started_at", { withTimezone: true }),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export type AiAssistantUser = typeof aiAssistantUsersTable.$inferSelect;
export type AiAssistantMessage = typeof aiAssistantMessagesTable.$inferSelect;
export type AiAssistantSettings = typeof aiAssistantSettingsTable.$inferSelect;
export type AiAssistantMemory = typeof aiAssistantMemoriesTable.$inferSelect;
export type AiAssistantState = typeof aiAssistantStateTable.$inferSelect;
export type AiAssistantJob = typeof aiAssistantJobsTable.$inferSelect;
export type AiAssistantTopic = typeof aiAssistantTopicsTable.$inferSelect;

// ─── Persisted scan sessions ───────────────────────────────────────────────
// A resumable email/item census lives in an in-process cache, so a restart
// (deploy, crash, Render recycle) loses the cursor and the parsed rows — the
// job then either restarts a multi-minute scan or fails outright. This table
// mirrors the in-memory session to Postgres so a resumed scan continues from
// where it stopped, and so the background worker's progress is durable. Only
// DERIVED rows are stored (never the downloaded PDF buffers).
export const aiAssistantScanSessionsTable = pgTable("ai_assistant_scan_sessions", {
  /** The `scanCacheKey` of the census — one row per distinct scope. */
  key: text("key").primaryKey(),
  session: jsonb("session").$type<unknown>().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export type AiAssistantScanSession = typeof aiAssistantScanSessionsTable.$inferSelect;

// ─── Organization profiles (learned counterparts) ──────────────────────────
// What the assistant has learned about a counterparty: the names/aliases it goes
// by, the mail domains and mailboxes its documents arrive from, and the FORMATS
// of the document numbers it issues (`26R…` = their RFQ, `P26E…` = their PO).
//
// Two sources, both recorded in `sources`:
//   - "mail": inferred from a census (sender domain + the number shapes that
//     recur across their documents). Pure analysis — no model call, so it costs
//     no quota.
//   - "user": stated by the operator, including what the parts of a number MEAN
//     (which layout analysis alone cannot prove).
//
// `slug` is the identity key: the same company spelled two ways must not create
// two rows, or the learned formats would be split across them.
export const aiAssistantOrgProfilesTable = pgTable("ai_assistant_org_profiles", {
  id: serial("id").primaryKey(),
  /** Canonical identity key (normalised name/alias), unique. */
  slug: text("slug").notNull().unique(),
  nameAr: text("name_ar"),
  nameEn: text("name_en"),
  /** Every name it is known by, including learned aliases. */
  aliases: jsonb("aliases").$type<string[]>().notNull().default([]),
  /** Mail domains belonging to it. */
  domains: jsonb("domains").$type<string[]>().notNull().default([]),
  /** Mailboxes its documents land in. */
  mailboxes: jsonb("mailboxes").$type<string[]>().notNull().default([]),
  /** Learned document-number formats (see `org-profiles.ts`). */
  documentFormats: jsonb("document_formats").$type<unknown>().notNull().default([]),
  notes: text("notes"),
  /** 0-100, grows with corroboration; never used to hide a rule. */
  confidence: integer("confidence").notNull().default(0),
  evidenceCount: integer("evidence_count").notNull().default(0),
  /** Which sources contributed: "mail" and/or "user". */
  sources: jsonb("sources").$type<string[]>().notNull().default([]),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export type AiAssistantOrgProfile = typeof aiAssistantOrgProfilesTable.$inferSelect;

// ─── Incidents ─────────────────────────────────────────────────────────────
// A durable record of every reply that failed or needed correcting (gave up,
// ungrounded fact, contradicted claim, unkept promise, tool errors, timeout).
// The in-memory metrics ring is lost on every restart; this is what lets a
// failure become a regression case instead of a one-off diagnosis.
export const aiAssistantIncidentsTable = pgTable("ai_assistant_incidents", {
  id: serial("id").primaryKey(),
  phone: text("phone").notNull(),
  question: text("question").notNull(),
  reply: text("reply").notNull().default(""),
  kinds: jsonb("kinds").$type<string[]>().notNull(),
  detail: jsonb("detail").$type<Record<string, unknown>>(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * A durable record of every agent task: the plan, the steps, the tools used,
 * the errors and the cost. `metrics.ts` keeps its history in memory and loses
 * it on restart; an auditable log must survive, because the question that
 * matters is «what did it do when it produced this figure», asked later.
 */
export const aiAssistantTaskLogTable = pgTable("ai_assistant_task_log", {
  id: serial("id").primaryKey(),
  phone: text("phone").notNull(),
  goal: text("goal").notNull(),
  outcome: text("outcome").notNull(),
  plan: jsonb("plan"),
  steps: jsonb("steps"),
  toolsUsed: jsonb("tools_used"),
  modelCalls: integer("model_calls").notNull().default(0),
  toolCalls: integer("tool_calls").notNull().default(0),
  errors: jsonb("errors"),
  durationMs: integer("duration_ms").notNull().default(0),
  createdAt: text("created_at").notNull(),
});

/**
 * A question the assistant asked with tappable options, waiting for the
 * operator's answer.
 *
 * It is PERSISTED rather than held in memory because the answer arrives as a
 * separate webhook, seconds or minutes later, possibly after a deploy has
 * replaced the process. In memory the tap would find nothing and the operator
 * would get silence — the failure mode this whole module keeps removing.
 *
 * `usedAt` (not a delete) makes a redelivered webhook harmless: Meta retries a
 * tap it could not ack, and a second execution would run the agent twice.
 */
export const aiAssistantPendingQuestionsTable = pgTable(
  "ai_assistant_pending_questions",
  {
    /** Short opaque id embedded in the button payload (`aiopt:<id>:<index>`). */
    id: text("id").primaryKey(),
    phone: text("phone").notNull(),
    body: text("body").notNull(),
    /** `[{ label, description? }]` — order is the payload index. */
    options: jsonb("options").$type<unknown>().notNull(),
    /**
     * `question` (an answer the reply depends on) or `suggest` (next steps the
     * reply already answered). Persisted so a tap that arrives after a deploy is
     * still read as the right kind.
     */
    kind: text("kind"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
  },
  (t) => [index("ai_assistant_pending_questions_phone_idx").on(t.phone, t.createdAt)],
);

export type AiAssistantPendingQuestion = typeof aiAssistantPendingQuestionsTable.$inferSelect;
