import {
  pgTable,
  text,
  serial,
  integer,
  numeric,
  boolean,
  timestamp,
  jsonb,
  index,
} from "drizzle-orm/pg-core";

/** One payroll run per month (YYYY-MM). Draft can be recalculated or deleted; approved is locked. */
export const hrPayrollRunsTable = pgTable("hr_payroll_runs", {
  id: serial("id").primaryKey(),
  period: text("period").notNull().unique(),
  status: text("status").notNull().default("draft"),
  settingsSnapshot: jsonb("settings_snapshot").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  approvedAt: timestamp("approved_at", { withTimezone: true }),
});

/** Payslip per employee in a run. Money columns are numeric(12,2). */
export const hrPayslipsTable = pgTable(
  "hr_payslips",
  {
    id: serial("id").primaryKey(),
    runId: integer("run_id").notNull(),
    employeeId: integer("employee_id").notNull(),
    basicSalary: numeric("basic_salary", { precision: 12, scale: 2 }).notNull(),
    allowances: numeric("allowances", { precision: 12, scale: 2 }).notNull(),
    bonuses: numeric("bonuses", { precision: 12, scale: 2 }).notNull(),
    incentives: numeric("incentives", { precision: 12, scale: 2 }).notNull(),
    deductions: numeric("deductions", { precision: 12, scale: 2 }).notNull(),
    absenceDays: integer("absence_days").notNull(),
    absenceAmount: numeric("absence_amount", { precision: 12, scale: 2 }).notNull(),
    /**
     * Days of APPROVED unpaid leave in the month. They are not absence — the
     * leave was granted — but they are not paid either, so they are deducted at
     * the daily rate on their own line.
     */
    unpaidLeaveDays: integer("unpaid_leave_days").notNull().default(0),
    unpaidLeaveAmount: numeric("unpaid_leave_amount", { precision: 12, scale: 2 })
      .notNull()
      .default("0"),
    finesApplied: numeric("fines_applied", { precision: 12, scale: 2 }).notNull(),
    finesDeferred: numeric("fines_deferred", { precision: 12, scale: 2 }).notNull(),
    socialEmployee: numeric("social_employee", { precision: 12, scale: 2 }).notNull(),
    healthEmployee: numeric("health_employee", { precision: 12, scale: 2 }).notNull(),
    incomeTax: numeric("income_tax", { precision: 12, scale: 2 }).notNull(),
    gross: numeric("gross", { precision: 12, scale: 2 }).notNull(),
    net: numeric("net", { precision: 12, scale: 2 }).notNull(),
    /**
     * WhatsApp delivery of this payslip to the employee. Kept on the payslip so
     * the payroll screen can show which employees still need a resend — nothing
     * is written to `whatsapp_chats`, which is the shared procurement inbox and
     * must not expose one employee's salary to their colleagues.
     */
    deliveryStatus: text("delivery_status").notNull().default("pending"),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
    deliveryError: text("delivery_error"),
  },
  (t) => [index("hr_payslips_run_idx").on(t.runId)],
);

/**
 * Public holidays — the days the company does not work, as DATA.
 *
 * Not a hard-coded list in the code: the leave rule, the attendance screen and
 * payroll all read the working calendar, and a holiday that lives only in code
 * cannot be corrected when the official announcement moves it by a day.
 *
 * `kind` is 'fixed' (a national date that never moves) or 'lunar' (a Hijri
 * occasion that depends on the sighting and the official announcement).
 * A lunar row is `provisional` until the announcement confirms it, and the note
 * says what it follows.
 *
 * `is_stale` exists so a boot can never silently remove a holiday: when a later
 * seed no longer lists a date that is already in the table, the row is flagged
 * rather than deleted — a holiday disappearing from the calendar is worse than
 * a stale one.
 */
export const hrPublicHolidaysTable = pgTable(
  "hr_public_holidays",
  {
    id: serial("id").primaryKey(),
    holidayDate: text("holiday_date").notNull().unique(),
    nameAr: text("name_ar").notNull(),
    nameEn: text("name_en"),
    year: integer("year").notNull(),
    kind: text("kind").notNull(),
    provisional: boolean("provisional").notNull().default(false),
    isStale: boolean("is_stale").notNull().default(false),
    source: text("source"),
    note: text("note"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("hr_public_holidays_year_idx").on(t.year)],
);
