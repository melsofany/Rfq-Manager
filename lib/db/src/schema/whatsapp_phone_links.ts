import { pgTable, text, integer, timestamp } from "drizzle-orm/pg-core";
import { suppliersTable } from "./suppliers";
import { employeesTable } from "./employees";

/**
 * The number → supplier decision for a WhatsApp number.
 *
 * A supplier's `phone` field can hold several numbers («a / b») and the inbound
 * webhook only ever compared the whole field, so a number we already know could
 * still land in the inbox with no supplier. This table is where a human's answer
 * is kept: either "this number belongs to supplier X" (also used to resolve
 * future inbound messages) or "dismiss this number" so the unlinked list stops
 * asking about it.
 *
 * `phone` is the canonical digits form (see `canonicalPhone`), not the raw
 * webhook spelling, so two spellings of one line cannot produce two decisions.
 */
export const whatsappPhoneLinksTable = pgTable("whatsapp_phone_links", {
  phone: text("phone").primaryKey(),
  supplierId: integer("supplier_id").references(() => suppliersTable.id, { onDelete: "cascade" }),
  /** `linked` — attached to `supplier_id`; `dismissed` — not a supplier, stop asking. */
  status: text("status").notNull().default("linked"),
  /** `manual` — an operator decided; kept for the audit trail. */
  source: text("source").notNull().default("manual"),
  employeeId: integer("employee_id").references(() => employeesTable.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export type WhatsappPhoneLink = typeof whatsappPhoneLinksTable.$inferSelect;
