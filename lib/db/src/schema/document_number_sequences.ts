import { pgTable, text, integer, bigint, timestamp, primaryKey } from "drizzle-orm/pg-core";

/**
 * The last number handed out per document series per year.
 *
 * Customer POs and customer RFQs used to take their number from
 * `MAX(existing number) + 1`, which freed a number as soon as the newest record
 * was deleted (live on 2026-12-22: CPO-2026-000496 belonged to a cancelled PO
 * and then to a different one) and collided when two saves ran together.
 *
 * A number is now allocated by ONE atomic statement against this table
 * (`shared/number-sequence.ts`): INSERT … ON CONFLICT DO UPDATE … RETURNING.
 * The value only ever grows, so a deleted record keeps its number forever, and
 * it is stored in the database, so a restart cannot reset it.
 *
 * DDL lives in `artifacts/api-server/src/shared/init-db.ts` (CREATE TABLE IF NOT
 * EXISTS) — this file only describes the table to the ORM.
 */
export const documentNumberSequencesTable = pgTable(
  "document_number_sequences",
  {
    /** `customer_po` | `customer_rfq` — one counter per series. */
    series: text("series").notNull(),
    year: integer("year").notNull(),
    lastValue: bigint("last_value", { mode: "number" }).notNull().default(0),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.series, t.year] })],
);

export type DocumentNumberSequence = typeof documentNumberSequencesTable.$inferSelect;
