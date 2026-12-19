import { pgTable, text, serial, timestamp, boolean, jsonb, integer } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

export const suppliersTable = pgTable("suppliers", {
  id: serial("id").primaryKey(),
  supplierId: text("supplier_id"),
  name: text("name").notNull(),
  contactPerson: text("contact_person"),
  email: text("email"),
  phone: text("phone"),
  // «رقم هاتف إضافي» — a second number, kept apart from the WhatsApp number.
  phone2: text("phone2"),
  // Is `phone` a working WhatsApp number? `verified` only after the provider
  // confirmed delivery of the welcome; `unconfirmed` when we could not tell
  // (transient failure — NOT a working number); `not_on_whatsapp` when the
  // provider said the number has no account there.
  whatsappVerified: text("whatsapp_verified"),
  whatsappVerifiedAt: timestamp("whatsapp_verified_at", { withTimezone: true }),
  address: text("address"),
  // بيانات السجل التجاري والتسجيل الضريبي
  commercialRegister: text("commercial_register"),
  taxRegistration: text("tax_registration"),
  // بيانات الحساب البنكي للدفع
  bankName: text("bank_name"),
  // اسم صاحب الحساب كما هو مسجَّل لدى البنك
  bankAccountHolder: text("bank_account_holder"),
  bankAccountNumber: text("bank_account_number"),
  iban: text("iban"),
  swiftCode: text("swift_code"),
  bankBranch: text("bank_branch"),
  category: text("category").notNull().default("general"),
  isActive: boolean("is_active").notNull().default(true),
  // Whether the supplier issues VAT invoices (ض.ق.م.). Deals from non-VAT
  // suppliers (غير مُسجَّل‌ين) carry NO deductible input VAT — the full purchase
  // amount becomes cost (or expense), creating a VAT deficit the company must
  // absorb. Defaults true (registered suppliers) so existing rows count as VAT.
  invoiceHasVat: boolean("invoice_has_vat").notNull().default(true),
  // Timestamp of the last manual reactivation (false→true). The auto-deactivate
  // sweep counts unanswered sends since GREATEST(last_offer, reactivated_at),
  // so reactivating a supplier resets its no-reply counter and it takes 10
  // MORE unanswered sends to auto-deactivate again.
  reactivatedAt: timestamp("reactivated_at", { withTimezone: true }),
  // When the supplier himself confirmed his registration data through the
  // one-time registration link (entered twice, matched, then written here).
  // Set once and never cleared — the confirmation is a fact about the record,
  // not a permission. The link itself dies on completion; this stamp is what
  // the supplier page shows as «مؤكَّد من المورد».
  registrationVerifiedAt: timestamp("registration_verified_at", { withTimezone: true }),
  // The phone/email we last ADDRESSED this supplier on, and when. The operator's
  // rule is that a supplier is welcomed when we first contact him or when his
  // phone/email changes; these two columns are what make "first" and "changed"
  // decidable. `greetedPhone`/`greetedEmail` are set on every send, so the
  // comparison is against the contact we actually used, not against whatever the
  // supplier row happens to hold now.
  greetedPhone: text("greeted_phone"),
  greetedEmail: text("greeted_email"),
  greetedAt: timestamp("greeted_at", { withTimezone: true }),
  // What the supplier trades in, captured by the supplier portal's public form.
  // «البنود» and «العلامات التجارية» are free text the category catalogue cannot
  // hold, and they are the applicant's own words — the reviewer checks them
  // against the uploaded invoices.
  suppliedItems: jsonb("supplied_items").$type<string[]>().notNull().default([]),
  brandNames: jsonb("brand_names").$type<string[]>().notNull().default([]),
  // Which portal application produced this supplier — the trace from a supplier
  // row back to the form and its uploaded documents.
  portalApplicationId: integer("portal_application_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});

/**
 * One row per welcome we tried to send to a new supplier — the provider's
 * message id and its final state. «مرة واحدة لكل مورد»: the create flow is the
 * only writer, and a retry updates this row instead of sending again.
 */
export const supplierWhatsappWelcomesTable = pgTable("supplier_whatsapp_welcomes", {
  id: serial("id").primaryKey(),
  // Null when the send was refused before a supplier existed.
  supplierId: integer("supplier_id"),
  phone: text("phone").notNull(),
  templateName: text("template_name").notNull(),
  waMessageId: text("wa_message_id"),
  // sent | delivered | not_on_whatsapp | failed
  status: text("status").notNull(),
  errorCode: text("error_code"),
  errorDetail: text("error_detail"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});

export const insertSupplierSchema = createInsertSchema(suppliersTable).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});
export type InsertSupplier = z.infer<typeof insertSupplierSchema>;
export type Supplier = typeof suppliersTable.$inferSelect;
