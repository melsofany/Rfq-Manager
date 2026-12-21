import { pgTable, serial, integer, text, timestamp } from "drizzle-orm/pg-core";
import { whatsappChatsTable } from "./whatsapp_chats";
import { rfqTable } from "./rfq";

/**
 * Which RFQ a WhatsApp message is about.
 *
 * Before this table a message carried no request number at all, so «the supplier
 * replied» could never be read per RFQ: the conversation was one flat thread and
 * the only trace of a send was a `sent_log` row with no message id. The link is
 * written for a message only when the conversation makes it decidable, and
 * `method` + `confidence` are stored WITH it so a reader can tell a quoted send
 * apart from an inference — a link that cannot be explained is worse than none.
 */
export const whatsappRfqLinksTable = pgTable("whatsapp_rfq_links", {
  id: serial("id").primaryKey(),
  /** One link per message: a message is about one request. */
  messageId: integer("message_id")
    .notNull()
    .unique()
    .references(() => whatsappChatsTable.id, { onDelete: "cascade" }),
  rfqId: integer("rfq_id")
    .notNull()
    .references(() => rfqTable.id, { onDelete: "cascade" }),
  /**
   * `body` — the RFQ number is printed in the message we sent;
   * `quoted` — the message replies to a message already linked;
   * `reply_to_last_send` — the message follows the last RFQ we sent that number.
   */
  method: text("method").notNull(),
  /** `exact` (body/quoted) · `high` (one RFQ in the reply window) · `medium` (several). */
  confidence: text("confidence").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export type WhatsappRfqLink = typeof whatsappRfqLinksTable.$inferSelect;
