import { pgTable, text, serial, timestamp, integer, numeric } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";
import { employeesTable } from "./employees";
import { customersTable } from "./customers";
import { customerRfqsTable, customerRfqItemsTable } from "./customer_rfqs";

// أمر شراء العميل — Customer Purchase Order
// A customer PO can mix items from several customer RFQs, and the same
// customer_rfq_item can appear on more than one customer PO (partial
// shipments). A customer PO may also arrive with no customer RFQ number, so
// both the RFQ and item links are nullable. The owning customer is explicitly
// selected on entry (customerId/customerName), so a PO's customer is known even
// without an RFQ link.
export const customerPosTable = pgTable("customer_pos", {
  id: serial("id").primaryKey(),
  internalPoNo: text("internal_po_no").notNull().unique(),
  customerPoNo: text("customer_po_no").notNull(),
  customerId: integer("customer_id").references(() => customersTable.id),
  customerName: text("customer_name"),
  poDate: text("po_date"),
  buyerName: text("buyer_name"),
  employeeId: integer("employee_id").references(() => employeesTable.id),
  employeeName: text("employee_name"),
  notes: text("notes"),
  // draft | sent | cancelled
  status: text("status").notNull().default("draft"),
  // ── Cancelled (ملغي) ───────────────────────────────────────────────────────
  // A customer can cancel an order AFTER sending it (EDC cancelled P26E20855
  // two hours after it was entered). The record is never deleted — it is the
  // evidence that the order existed and what it was — so cancellation is a
  // state change: the status flips to "cancelled", every line's quantity is
  // zeroed, and who/when/why is kept here.
  cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
  cancelledByEmployeeId: integer("cancelled_by_employee_id").references(() => employeesTable.id),
  cancelledByName: text("cancelled_by_name"),
  cancelReason: text("cancel_reason"),
  // The status the PO had before it was cancelled ("draft" | "sent"), so an
  // explicit un-cancel restores it faithfully instead of guessing. Null while
  // the PO is not cancelled.
  statusBeforeCancel: text("status_before_cancel"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});

export const customerPoItemsTable = pgTable("customer_po_items", {
  id: serial("id").primaryKey(),
  // Nullable: an item REMOVED from its customer PO (PATCH /customer-po/:id)
  // is kept as a detached, cancelled row so the items sheet view can still
  // show its order data with the red-flag styling instead of losing it.
  customerPoId: integer("customer_po_id").references(() => customerPosTable.id, {
    onDelete: "cascade",
  }),
  // Link back to the originating customer RFQ (nullable for POs without one).
  customerRfqId: integer("customer_rfq_id").references(() => customerRfqsTable.id),
  // The specific customer RFQ line item this PO line was sourced from. Nullable
  // for free/manual lines, and intentionally NOT unique: the same item may be
  // ordered again on a later PO (partial shipments).
  //
  // RESTRICT (not SET NULL): a PO line's link to its originating RFQ item is
  // historical evidence and must never be silently erased by deleting the RFQ
  // item. RFQ items are soft-cancelled (`is_cancelled`) instead.
  customerRfqItemId: integer("customer_rfq_item_id").references(() => customerRfqItemsTable.id, {
    onDelete: "restrict",
  }),
  partNo: text("part_no"),
  lineItem: text("line_item"),
  description: text("description"),
  uom: text("uom"),
  qty: numeric("qty", { precision: 15, scale: 4 }),
  unitPrice: numeric("unit_price", { precision: 15, scale: 4 }),
  deliveryDate: text("delivery_date"),
  // Delivery summary — rolled up from customer_po_item_deliveries so the UI can
  // render a snapshot. Guarded in the API: delivered qty may not exceed the
  // accepted qty received from the supplier on the linked purchase_order_items.
  totalDeliveredQty: numeric("total_delivered_qty", { precision: 15, scale: 4 }),
  totalRejectedByCustomerQty: numeric("total_rejected_by_customer_qty", {
    precision: 15,
    scale: 4,
  }),
  // pending | partial | delivered | rejected
  deliveryStatus: text("delivery_status").notNull().default("pending"),
  // Manual highlight (admin/accountant): color row tint shown on `/items`
  // (سجل البنود والطلبات) + free-form note appended to the «السبب» column.
  // Cleared together (both null) or set together.
  highlightColor: text("highlight_color"),
  highlightNote: text("highlight_note"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const insertCustomerPoSchema = createInsertSchema(customerPosTable).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});
export type InsertCustomerPo = z.infer<typeof insertCustomerPoSchema>;
export type CustomerPo = typeof customerPosTable.$inferSelect;

export const insertCustomerPoItemSchema = createInsertSchema(customerPoItemsTable).omit({
  id: true,
  createdAt: true,
});
export type InsertCustomerPoItem = z.infer<typeof insertCustomerPoItemSchema>;
export type CustomerPoItem = typeof customerPoItemsTable.$inferSelect;

/**
 * سعر الشراء اليدوي — a purchase price a person typed on the items sheet
 * (`/items` → «سجل البنود والطلبات») for a line whose displayed customer PO
 * has no unit price (or the row has no PO).
 *
 * The price the sheet shows normally comes from the displayed customer PO
 * (`customer_po_items.unit_price`). This table holds ONLY the manual exception,
 * keyed to the exact sheet row: the customer RFQ line, plus the customer PO line
 * when the row has one (a PO line that could not be matched to an RFQ item is a
 * row of its own, so it is keyed by its PO line alone).
 *
 * A manual price never replaces a customer-PO price silently — the API refuses
 * the write for a row whose visible PO already carries a unit price.
 *
 * DDL lives in init-db.ts: two PARTIAL unique indexes keep one manual price per
 * row, because NULLs are distinct in a unique index and a plain UNIQUE would let
 * the no-PO rows duplicate.
 */
export const purchasePriceOverridesTable = pgTable("purchase_price_overrides", {
  id: serial("id").primaryKey(),
  customerRfqItemId: integer("customer_rfq_item_id").references(() => customerRfqItemsTable.id, {
    onDelete: "cascade",
  }),
  customerPoItemId: integer("customer_po_item_id").references(() => customerPoItemsTable.id, {
    onDelete: "cascade",
  }),
  price: numeric("price", { precision: 15, scale: 4 }).notNull(),
  // Who typed it and when — shown in the cell's tooltip so a hand-entered price
  // is never mistaken for one that came from a PO.
  enteredBy: integer("entered_by"),
  enteredByName: text("entered_by_name"),
  enteredAt: timestamp("entered_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});

export type PurchasePriceOverride = typeof purchasePriceOverridesTable.$inferSelect;
