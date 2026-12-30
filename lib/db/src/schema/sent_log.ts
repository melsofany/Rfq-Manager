import {
  pgTable,
  text,
  serial,
  timestamp,
  integer,
  boolean,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";
import { rfqTable, rfqItemsTable } from "./rfq";
import { suppliersTable } from "./suppliers";
import { employeesTable } from "./employees";

export const sentLogTable = pgTable("sent_log", {
  id: serial("id").primaryKey(),
  rfqId: integer("rfq_id")
    .notNull()
    .references(() => rfqTable.id, { onDelete: "cascade" }),
  supplierId: integer("supplier_id")
    .notNull()
    .references(() => suppliersTable.id),
  employeeId: integer("employee_id").references(() => employeesTable.id),
  token: text("token").notNull().unique(),
  closeDate: text("close_date"),
  linkOpened: boolean("link_opened").notNull().default(false),
  openCount: integer("open_count").notNull().default(0),
  firstOpenedAt: timestamp("first_opened_at", { withTimezone: true }),
  lastOpenedAt: timestamp("last_opened_at", { withTimezone: true }),
  offerSubmitted: boolean("offer_submitted").notNull().default(false),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const insertSentLogSchema = createInsertSchema(sentLogTable).omit({
  id: true,
  createdAt: true,
});
export type InsertSentLog = z.infer<typeof insertSentLogSchema>;
export type SentLog = typeof sentLogTable.$inferSelect;

/**
 * The lines a single send actually carried.
 *
 * One RFQ can go out in parts: the operator may tick two lines for one
 * supplier and leave the rest for another. `sent_log` records the send as a
 * whole; this table records WHICH lines it covered, so the supplier link shows
 * exactly those lines and nothing else.
 *
 * A send with no rows here means "the whole RFQ" — that is how every send
 * worked before per-line sending existed, so old rows keep their meaning and
 * need no backfill.
 */
export const sentLogItemsTable = pgTable(
  "sent_log_items",
  {
    id: serial("id").primaryKey(),
    sentLogId: integer("sent_log_id")
      .notNull()
      .references(() => sentLogTable.id, { onDelete: "cascade" }),
    rfqItemId: integer("rfq_item_id")
      .notNull()
      .references(() => rfqItemsTable.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("sent_log_items_unique").on(t.sentLogId, t.rfqItemId)],
);

export type SentLogItem = typeof sentLogItemsTable.$inferSelect;
