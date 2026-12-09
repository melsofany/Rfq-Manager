/**
 * Task lanes — one conversation, several tasks, no mixing.
 *
 * ## The defect this removes
 *
 * The assistant kept ONE flat lane per phone: `loadHistory()` returned the last
 * 12 rows of `ai_assistant_messages` for the phone, and `ai_assistant_state` was
 * a single row per phone holding the last document / supplier / part / period /
 * job. That is correct while the operator is doing one thing and wrong the
 * moment two are in play:
 *
 *   - a census on EDC mail is running in the background,
 *   - the operator asks about the price of one part,
 *   - the next question («وطب آخر سعر له؟») resolves «له» against whichever
 *     entity was written LAST — possibly from the other task,
 *   - and the answer quotes a number that belongs to the other task, with no
 *     trace that it came from elsewhere.
 *
 * Prompt wording cannot fix that: the other task's turns are physically in the
 * message list. The fix is to give each task its OWN lane (its own history and
 * its own entities) and to route each inbound message to one lane.
 *
 * ## What is deliberately NOT here
 *
 * No model call. Routing a message to a lane is a scoring decision over text the
 * operator wrote plus the lanes' own recorded entities — deterministic, free,
 * and unit-testable. A model call here would cost the scarce daily quota on
 * every single message and could not be reasoned about when it misroutes.
 *
 * No table access either: this module is pure. Persistence lives in `topics.ts`.
 */

import { randomBytes } from "node:crypto";

/**
 * The lanes a message can be routed to, as the router sees them.
 *
 * `lastActivityAt` is epoch milliseconds because the decision only needs ordering
 * and an age cutoff; the database column stays a timestamptz.
 */
export interface LaneView {
  topicId: string;
  title: string;
  lastActivityAt: number;
  lastDocumentNumber?: string | null;
  lastPartNo?: string | null;
  lastSupplier?: string | null;
  lastCustomer?: string | null;
  lastPeriod?: string | null;
  lastJobId?: number | null;
}

export interface LaneDecision {
  kind: "continue" | "new";
  topicId?: string;
  /**
   * Why this lane, in one short phrase. A mis-routed turn is invisible to the
   * operator (they just get a wrong answer), so the reason travels to the log.
   */
  reason: string;
}

/**
 * A short, opaque lane id.
 *
 * Opaque on purpose: it travels into `ai_assistant_messages.topic_id` and into a
 * log line, and it must never be mistaken for a business identifier.
 */
/**
 * The identity of one task lane, as a string.
 *
 * `<phone>` alone is the legacy single-task identity, so every key built without
 * a lane keeps the exact shape it had before lanes existed — that is what lets a
 * census started before the upgrade still be resumed afterwards.
 */
export function laneKey(phone: string, topicId?: string | null): string | undefined {
  return topicId ? `${phone}:${topicId}` : undefined;
}

export function newTopicId(): string {
  return randomBytes(6).toString("hex");
}

/** A lane older than this stops competing for new messages. */
export const LANE_OPEN_TTL_MS = 12 * 60 * 60 * 1000;

/** How many open lanes one phone may have; the oldest is closed beyond this. */
export const MAX_OPEN_LANES = 5;

/** Lane titles are for the operator's eye and for a button, so they stay short. */
export const LANE_TITLE_MAX = 60;

/**
 * A document-shaped token: letters AND digits, at least four characters
 * (`P26E11407`, `CPO-1183`, `26R4412`). Matched case-insensitively.
 */
const DOC_TOKEN_RE = /\b(?=[a-z0-9._-]*\d)(?=[a-z0-9._-]*[a-z])[a-z0-9][a-z0-9._-]{3,}\b/i;

/** A bare long number is a plausible document/part id on its own. */
const LONG_NUMBER_RE = /\b\d{5,}\b/;

/**
 * Words that make a message a FOLLOW-UP rather than a new task: they lean on
 * something already said («له», «بتاعه», «كمّل»). A follow-up with no entity of
 * its own belongs to whatever lane was active — asking "which task?" for
 * «وطب آخر سعر له؟» would be worse than assuming.
 */
const FOLLOW_UP_TOKENS = [
  "له",
  "لها",
  "لهم",
  "بتاعه",
  "بتاعها",
  "بتاع",
  "ده",
  "دي",
  "دا",
  "دول",
  "كمّل",
  "كمل",
  "كمّلها",
  "طيب",
  "طب",
  "وكمان",
  "كمان",
  "نفسه",
  "نفسها",
  "وبعدين",
  "وعليه",
  "عنها",
  "عنه",
  "فيه",
  "فيها",
];

/**
 * The same tokens, normalised, because `normalize` strips the shadda: the
 * operator's «كمّل» and «كمل» must both match, and a literal list of one spelling
 * silently missed the other.
 */
const FOLLOW_UP_SET = new Set(FOLLOW_UP_TOKENS.map((t) => normalize(t)));

/** A follow-up is short by nature; a long message that merely contains «كمان» is not. */
const FOLLOW_UP_MAX_CHARS = 90;

/** Tokens too common to prove a lane match on their own. */
const TITLE_STOPWORDS = new Set([
  "من",
  "في",
  "على",
  "عن",
  "الى",
  "إلى",
  "مع",
  "كل",
  "بعد",
  "قبل",
  "ايه",
  "إيه",
  "كام",
  "كم",
  "هو",
  "هي",
  "التي",
  "الذي",
  "وامر",
  "أوامر",
  "اوامر",
]);

function normalize(value: string): string {
  return (
    value
      .toLowerCase()
      // Arabic diacritics and tatweel: «مُورّد» and «مورد» are the same word.
      .replace(/[\u064B-\u0652\u0640]/g, "")
      // Alef/ya/ta-marbuta variants: an operator types the same name four ways.
      .replace(/[أإآ]/g, "ا")
      .replace(/ى/g, "ي")
      .replace(/ة/g, "ه")
      .replace(/\s+/g, " ")
      .trim()
  );
}

/** The document-shaped anchors in a message, normalized. */
export function anchorsIn(text: string): string[] {
  const out = new Set<string>();
  const source = text || "";
  const doc = source.match(DOC_TOKEN_RE)?.[0];
  if (doc && /\d/.test(doc)) out.add(normalize(doc));
  const long = source.match(LONG_NUMBER_RE)?.[0];
  if (long) out.add(long);
  return [...out];
}

/**
 * Words that open a question which cannot stand alone: «كام؟» after a list, «امتى؟»
 * after a date, «ازاي؟» after a number. They are not in FOLLOW_UP_TOKENS because
 * they name nothing; they only point at the previous turn.
 */
const CONTEXT_QUESTION_TOKENS = new Set(
  [
    "كام",
    "كم",
    "امتي",
    "مين",
    "ليه",
    "ليش",
    "ازاي",
    "فين",
    "بكام",
    "قد",
    "ايه",
    "بقى",
    "باقي",
    "تاني",
    "كده",
    "وريني",
    "قولي",
    "هات",
    "اعمل",
    "اعملها",
    "اعمله",
    "طلع",
    "اطلع",
    "طب",
  ].map((t) => normalize(t)),
);

/**
 * A short message that names nothing new belongs to the ACTIVE lane.
 *
 * This is the rule the live transcript needed: the operator was asked «هل تقصد
 * موردًا محددًا أم كل الموردين؟» and answered «كل الموردين». That answer carries
 * no question word and no entity, so the word list rejected it, and it opened a
 * new lane whose history was empty — the model then never saw the question it was
 * answering and produced a supplier ranking instead of the last purchase order.
 *
 * So: a message under this length that carries no document/part anchor, no Latin
 * name and no number is a continuation. A NEW task in this product almost always
 * names something (a supplier, a part, an order, a period) or is longer than this.
 */
const SHORT_CONTINUATION_MAX_CHARS = 24;

/** File-format words are not identities: «اعمل PDF» continues the task. */
const FORMAT_WORDS = new Set(["pdf", "excel", "xls", "xlsx", "csv", "word", "doc", "docx"]);

/** True when the message carries a new subject of its own. */
export function namesNewSubject(text: string): boolean {
  const raw = (text || "").trim();
  if (!raw) return false;
  if (anchorsIn(raw).length > 0) return true;
  if (/\d/.test(raw)) return true;
  const latin: string[] = raw.match(/[A-Za-z]{2,}/g) ?? [];
  return latin.some((word) => !FORMAT_WORDS.has(word.toLowerCase()));
}

/** A short message with nothing new in it continues the task already in play. */
export function looksLikeContinuation(text: string): boolean {
  const raw = (text || "").trim();
  if (!raw) return false;
  if (normalize(raw).length > SHORT_CONTINUATION_MAX_CHARS) return false;
  // ONE word is a task name, not an answer: «حصر» alone asks for a new census, and
  // the existing rule that a single shared word must not claim a message stays.
  // Single-word continuations («كام؟»، «امتى؟») are caught by the question-word
  // rule that runs before this one.
  const tokens = normalize(raw)
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
  if (tokens.length < 2) return false;
  return !namesNewSubject(raw);
}

/**
 * A short message, in characters, that can lean on the previous turn.
 *
 * Kept tight on purpose: at 34 characters «ايه اخر امر شراء صادر لمورد», a
 * complete new question that merely opens with a question word, read as a
 * follow-up and would have been appended to whatever lane was active.
 */
const SHORT_CONTEXT_MAX_CHARS = 18;

/**
 * True when the message leans on something already said, without naming it.
 *
 * Two ways to qualify:
 *   1. it carries one of the explicit follow-up words («له»، «بتاعه»، «كمّل») —
 *      regardless of length, because those words are unambiguous;
 *   2. it is SHORT and opens with a word that cannot answer anything on its own
 *      («كام؟»، «امتى؟»، «ازاي؟») and carries no new identity — no document-like
 *      token, no Latin/uppercase name, no 3+ digit number.
 *
 * The second rule is what the fixed list got wrong: «كام؟» is the most common
 * follow-up an operator types, and it opened a brand-new lane with no history,
 * so the assistant answered a bare question with no context at all.
 */
export function looksLikeFollowUp(text: string): boolean {
  const raw = (text || "").trim();
  if (!raw || raw.length > FOLLOW_UP_MAX_CHARS) return false;
  // A message that names a document/part id is a task in its own right, even if
  // it also says «ده»: «وده أمر الشراء P26E11407؟».
  if (anchorsIn(raw).length > 0) return false;
  const normalized = normalize(raw);
  const tokens = normalized.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  if (tokens.some((t) => FOLLOW_UP_SET.has(t))) return true;

  if (normalized.length > SHORT_CONTEXT_MAX_CHARS) return false;
  // A name or a number is a new subject: «كام بند في ميل EDC؟» is not a follow-up
  // just because it starts with «كام».
  if (/[A-Z]/.test(raw)) return false;
  if (/\d{3,}/.test(raw)) return false;
  // «وباقي البنود؟» carries the same word as «باقي»: the conjunction is glued to
  // it, so the prefix is stripped before matching.
  const bare = (t: string) =>
    t.length > 3 && (t.startsWith("و") || t.startsWith("ف")) ? t.slice(1) : t;
  return tokens.some((t) => CONTEXT_QUESTION_TOKENS.has(t) || CONTEXT_QUESTION_TOKENS.has(bare(t)));
}

/** The lane's own recorded entities, strongest first, as normalised strings. */
function laneEntities(lane: LaneView): Array<{ value: string; weight: number; kind: string }> {
  const out: Array<{ value: string; weight: number; kind: string }> = [];
  const push = (value: string | null | undefined, weight: number, kind: string) => {
    const clean = normalize(String(value ?? ""));
    // One- and two-character values match everything; they prove nothing.
    if (clean.length >= 3) out.push({ value: clean, weight, kind });
  };
  // A document number is the strongest identity a procurement question has.
  push(lane.lastDocumentNumber, 3, "رقم المستند");
  push(lane.lastPartNo, 2, "البند");
  push(lane.lastSupplier, 2, "المورد");
  push(lane.lastCustomer, 2, "العميل");
  // `lastPeriod` and `lastJobId` are deliberately NOT scored: «2026» and a bare
  // job number appear in questions about anything, so they would drag unrelated
  // messages into whichever lane happened to record them.
  return out;
}

/** Title words that actually identify a task, for a weak-match score. */
function titleTokens(lane: LaneView): string[] {
  return normalize(lane.title)
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length >= 4 && !TITLE_STOPWORDS.has(t));
}

interface LaneScore {
  lane: LaneView;
  score: number;
  evidence: string;
}

function scoreLane(text: string, lane: LaneView): LaneScore {
  const normalizedText = normalize(text);
  let score = 0;
  let evidence = "";
  for (const entity of laneEntities(lane)) {
    if (normalizedText.includes(entity.value)) {
      score += entity.weight;
      if (!evidence) evidence = `${entity.kind} ${entity.value}`;
    }
  }
  const hits = titleTokens(lane).filter((t) => normalizedText.includes(t)).length;
  if (hits > 0) {
    score += Math.min(hits, 2);
    if (!evidence) evidence = "كلمات من عنوان المهمة";
  }
  return { lane, score, evidence };
}

/**
 * Route one inbound message to a lane.
 *
 * Order of authority:
 *   1. an entity the lane itself recorded (document > part/supplier/customer),
 *   2. the words of the lane's title,
 *   3. recency, when the message is a follow-up that names nothing.
 *
 * A message that matches no lane and is not a follow-up starts a NEW lane: the
 * operator moved on to a different task, and keeping them in the old lane is
 * exactly the bleed this module exists to stop.
 */
export function resolveLane(text: string, lanes: LaneView[]): LaneDecision {
  const open = (lanes || []).filter((l) => l && l.topicId);
  if (open.length === 0) return { kind: "new", reason: "لا توجد مهمة مفتوحة" };

  const ordered = [...open].sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  const active = ordered[0];
  const scored = open
    .map((lane) => scoreLane(text, lane))
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return b.lane.lastActivityAt - a.lane.lastActivityAt;
    });
  const best = scored[0];

  // A lane the message NAMES beats "follow the active lane". This order is the
  // fix for the misroute that answered from the wrong task: «EDC ورّد إيه الشهر
  // ده؟» names a supplier recorded in another lane, but the follow-up word «ده»
  // used to win first and the turn continued the ACTIVE lane — so the answer came
  // from a task the operator had not asked about.
  if (best && best.score >= 2) {
    return { kind: "continue", topicId: best.lane.topicId, reason: `تطابق ${best.evidence}` };
  }
  if (looksLikeFollowUp(text)) {
    return { kind: "continue", topicId: active.topicId, reason: "متابعة للمهمة النشطة" };
  }
  // Nothing scored and nothing named: a short message is a continuation, not a
  // new task. Opening a lane here is what left the model answering a bare
  // «كل الموردين» with no question in view.
  if (looksLikeContinuation(text)) {
    return { kind: "continue", topicId: active.topicId, reason: "رسالة قصيرة بلا موضوع جديد" };
  }
  return { kind: "new", reason: "طلب جديد لا يخص أي مهمة مفتوحة" };
}

/** A short, operator-facing title for a lane, from the message that started it. */
export function laneTitle(text: string): string {
  const clean = (text || "").replace(/\s+/g, " ").trim();
  if (!clean) return "مهمة";
  if (clean.length <= LANE_TITLE_MAX) return clean;
  const cut = clean.slice(0, LANE_TITLE_MAX);
  const lastSpace = cut.lastIndexOf(" ");
  const trimmed = (lastSpace > 20 ? cut.slice(0, lastSpace) : cut).replace(/[\s،,.:;-]+$/, "");
  return `${trimmed}…`;
}

/** A one-line description of what a lane is about, for the prompt and for buttons. */
export function laneAnchorSummary(lane: LaneView): string {
  const parts: string[] = [];
  if (lane.lastDocumentNumber) parts.push(`مستند ${lane.lastDocumentNumber}`);
  if (lane.lastPartNo) parts.push(`بند ${lane.lastPartNo}`);
  if (lane.lastSupplier) parts.push(`مورد ${lane.lastSupplier}`);
  if (lane.lastCustomer) parts.push(`عميل ${lane.lastCustomer}`);
  if (lane.lastJobId) parts.push(`مهمة #${lane.lastJobId}`);
  return parts.join(" · ");
}

/**
 * The prompt block that makes the other tasks VISIBLE.
 *
 * Returns "" for a single open lane: a conversation doing one thing must read
 * exactly as it did before this feature existed, with no extra instructions to
 * follow and no extra tokens spent.
 */
export function renderOpenLanesBlock(lanes: LaneView[], activeTopicId?: string | null): string {
  const open = (lanes || []).filter((l) => l && l.topicId);
  if (open.length < 2) return "";
  const ordered = [...open].sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  const lines = ordered.map((lane, i) => {
    const anchor = laneAnchorSummary(lane);
    const current = lane.topicId === activeTopicId ? " ← المهمة الحالية" : "";
    return `${i + 1}. ${lane.title}${anchor ? ` (${anchor})` : ""}${current}`;
  });
  return (
    `\n\nمهام مفتوحة في هذه المحادثة (${ordered.length}):\n${lines.join("\n")}\n` +
    `اعمل على المهمة الحالية وحدها. ممنوع أن تأخذ رقمًا أو جهة أو فترة من مهمة أخرى، ` +
    `وممنوع أن تجمع نتيجتين من مهمتين في رد واحد. ` +
    `إن كان سؤال المدير يخص مهمة غير الحالية فاسأله بـ ask_user عن المهمة المقصودة، ` +
    `واذكر أسماء المهام كخيارات، ثم أنهِ دورك.`
  );
}
