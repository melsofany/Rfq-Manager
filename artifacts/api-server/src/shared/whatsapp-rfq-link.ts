/**
 * Deciding which RFQ a WhatsApp message is about.
 *
 * The conversation is the evidence, and it is read in one direction only: the
 * message we send prints the request number, and the supplier's answer follows
 * the last request we sent him. Nothing here looks at prices or guesses at
 * intent — a message either carries its request number, quotes a message that
 * does, or arrives after exactly one identifiable send.
 *
 * A reply can follow several requests (three RFQs go out the same morning), and
 * then the answer is still the LAST one sent but the attribution is not certain.
 * That case is linked with `medium` confidence rather than dropped, and the
 * confidence travels with the link so a reader is never told more than the
 * conversation said. See `whatsapp_rfq_links` for how it is stored.
 */

/** The request number as the manager writes it: `CRQ-2026-000282`. */
export const RFQ_NO_PATTERN = /CRQ-\d{4}-\d{6}/i;

/**
 * How long after a send an inbound message can still be its reply. Two months of
 * silence followed by «مرحبا» is a new conversation, not an answer to an old
 * request, and linking it would invent a reply time that never happened.
 */
export const REPLY_WINDOW_DAYS = 30;

/**
 * The window in which other sends make a reply ambiguous. A supplier answering
 * the morning's single RFQ is answering that RFQ; a supplier who received three
 * different RFQs that week may be answering any of them.
 */
export const AMBIGUITY_WINDOW_DAYS = 7;

export type LinkMethod = "body" | "quoted" | "reply_to_last_send";
export type LinkConfidence = "exact" | "high" | "medium";

export interface RfqLinkDecision {
  rfqId: number;
  method: LinkMethod;
  confidence: LinkConfidence;
}

/** The first request number printed in a message body, or null. */
export function rfqNoFromBody(body: string | null | undefined): string | null {
  const match = RFQ_NO_PATTERN.exec(body ?? "");
  return match ? match[0].toUpperCase() : null;
}

export interface SentRfq {
  /** When we sent it. */
  at: Date;
  rfqId: number;
}

export interface InboundLinkInput {
  /** When the supplier's message arrived. */
  at: Date;
  /** The RFQ of the message this one quotes, when it quotes one we linked. */
  quotedRfqId?: number | null;
  /** Every linked outbound message to the same number. Order does not matter. */
  sends: SentRfq[];
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The link for an inbound message, or null when the conversation does not
 * decide it. A quote wins over timing: it names the message being answered.
 */
export function decideInboundLink(input: InboundLinkInput): RfqLinkDecision | null {
  if (input.quotedRfqId != null) {
    return { rfqId: input.quotedRfqId, method: "quoted", confidence: "exact" };
  }

  const at = input.at.getTime();
  const before = input.sends
    .filter((send) => send.at.getTime() < at)
    .sort((a, b) => a.at.getTime() - b.at.getTime());
  const last = before[before.length - 1];
  if (!last) return null;
  if (at - last.at.getTime() > REPLY_WINDOW_DAYS * DAY_MS) return null;

  const windowStart = at - AMBIGUITY_WINDOW_DAYS * DAY_MS;
  const inWindow = new Set(
    before.filter((send) => send.at.getTime() >= windowStart).map((send) => send.rfqId),
  );
  return {
    rfqId: last.rfqId,
    method: "reply_to_last_send",
    confidence: inWindow.size <= 1 ? "high" : "medium",
  };
}
