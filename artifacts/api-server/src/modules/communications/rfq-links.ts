import { db, rfqTable, whatsappChatsTable, whatsappRfqLinksTable } from "@workspace/db";
import { and, desc, eq, lt } from "drizzle-orm";
import { logger } from "../../shared/logger";
import {
  decideInboundLink,
  rfqNoFromBody,
  type LinkMethod,
  type LinkConfidence,
} from "../../shared/whatsapp-rfq-link";

/**
 * Writing the message → RFQ links.
 *
 * The rules live in `shared/whatsapp-rfq-link.ts`; this module is the database
 * side of them. Every function is best-effort: a link that fails to write must
 * never fail the message, because the message is the record and the link is a
 * reading of it.
 */

async function insertLink(
  messageId: number,
  rfqId: number,
  method: LinkMethod,
  confidence: LinkConfidence,
): Promise<void> {
  await db
    .insert(whatsappRfqLinksTable)
    .values({ messageId, rfqId, method, confidence })
    .onConflictDoNothing({ target: whatsappRfqLinksTable.messageId });
}

/**
 * Link an outbound message from the request number printed in its body.
 *
 * Every RFQ send writes «[RFQ CRQ-…] …» or «[PDF] RFQ-CRQ-….pdf», so the message
 * names its own request. A body with no number (a greeting, a PO, a typed reply)
 * is left unlinked rather than attached to whatever was sent nearby.
 */
export async function linkOutboundMessage(messageId: number, body: string): Promise<void> {
  const rfqNo = rfqNoFromBody(body);
  if (!rfqNo) return;
  try {
    const [rfq] = await db
      .select({ id: rfqTable.id })
      .from(rfqTable)
      .where(eq(rfqTable.internalRfqNo, rfqNo))
      .limit(1);
    if (!rfq) return;
    await insertLink(messageId, rfq.id, "body", "exact");
  } catch (err) {
    logger.warn({ err, messageId, rfqNo }, "WhatsApp RFQ link (outbound) failed — non-fatal");
  }
}

/** How many of a number's latest sends are considered when reading a reply. */
const SEND_LOOKBACK = 200;

/**
 * Link an inbound message to the request it answers.
 *
 * Looks at the same number's already-linked outbound messages, which is why the
 * outbound half must be linked first: the reply is read from the request the
 * supplier can see. A message quoting an older send follows the quote.
 */
export async function linkInboundMessage(messageId: number): Promise<void> {
  try {
    const [message] = await db
      .select()
      .from(whatsappChatsTable)
      .where(eq(whatsappChatsTable.id, messageId))
      .limit(1);
    if (!message || message.direction !== "inbound") return;

    let quotedRfqId: number | null = null;
    if (message.replyToMessageId) {
      const [quoted] = await db
        .select({ rfqId: whatsappRfqLinksTable.rfqId })
        .from(whatsappChatsTable)
        .innerJoin(
          whatsappRfqLinksTable,
          eq(whatsappRfqLinksTable.messageId, whatsappChatsTable.id),
        )
        .where(
          and(
            eq(whatsappChatsTable.phone, message.phone),
            eq(whatsappChatsTable.waMessageId, message.replyToMessageId),
          ),
        )
        .limit(1);
      quotedRfqId = quoted?.rfqId ?? null;
    }

    const sends = await db
      .select({ at: whatsappChatsTable.createdAt, rfqId: whatsappRfqLinksTable.rfqId })
      .from(whatsappChatsTable)
      .innerJoin(whatsappRfqLinksTable, eq(whatsappRfqLinksTable.messageId, whatsappChatsTable.id))
      .where(
        and(
          eq(whatsappChatsTable.phone, message.phone),
          eq(whatsappChatsTable.direction, "outbound"),
          lt(whatsappChatsTable.createdAt, message.createdAt),
        ),
      )
      .orderBy(desc(whatsappChatsTable.createdAt))
      .limit(SEND_LOOKBACK);

    const decision = decideInboundLink({
      at: message.createdAt,
      quotedRfqId,
      sends,
    });
    if (!decision) return;
    await insertLink(message.id, decision.rfqId, decision.method, decision.confidence);
  } catch (err) {
    logger.warn({ err, messageId }, "WhatsApp RFQ link (inbound) failed — non-fatal");
  }
}
