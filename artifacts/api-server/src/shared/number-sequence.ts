/**
 * Permanent document numbering — the ONE place a customer-PO / customer-RFQ
 * number is allocated.
 *
 * Both numbers used to be `MAX(existing number) + 1`. That has two failures:
 *
 *   1. Deleting the newest record FREES its number. Live on 2026-12-22:
 *      CPO-2026-000496 belonged to EDC PO P26E20855, the record was deleted on
 *      the owner's approval at 12:21, and P26E20844 was handed the same
 *      CPO-2026-000496 at 16:22 — one number, two orders, one day. Anything
 *      that had already quoted the number (WhatsApp, email, the audit log)
 *      pointed at the wrong order. CRFQ-2026-005030 was issued twice the same
 *      way.
 *   2. Two saves landing together both read the same MAX, so the loser hit the
 *      UNIQUE index on `internal_po_no` / `internal_no` and the save 500'd.
 *
 * The fix is a counter row per series per year (`document_number_sequences`).
 * Allocation is ONE statement — INSERT … ON CONFLICT DO UPDATE … RETURNING —
 * so Postgres serialises it: the statement takes the row lock, a concurrent
 * allocator waits and then takes the next value. Nothing ever decrements the
 * counter, so deleting a record cannot free its number, and the value lives in
 * the database, so a restart cannot reset it.
 *
 * The insert seeds itself from the highest number already in the table, so the
 * first allocation after this ships continues the live series instead of
 * restarting at 000001. The conflict branch keeps `GREATEST(counter + 1,
 * seed)` because a customer-RFQ number can be typed by hand: a number entered
 * above the counter must not be handed out again either.
 *
 * Callers pass their own handle when they need the allocation inside a
 * transaction; `db` is the default.
 */
import { db } from "@workspace/db";
import { sql } from "drizzle-orm";

/** The slice of the drizzle handle numbering needs (`db` or a transaction). */
export interface NumberingHandle {
  execute: (query: ReturnType<typeof sql>) => Promise<unknown>;
}

interface SeriesSpec {
  /** Row key in `document_number_sequences`. */
  key: string;
  /** Number prefix, e.g. `CPO` → `CPO-2026-000496`. */
  prefix: string;
  /** Table holding the existing numbers, used once to seed the counter. */
  table: string;
  /** Column holding the existing numbers (always UNIQUE in that table). */
  column: string;
}

const SERIES = {
  customer_po: {
    key: "customer_po",
    prefix: "CPO",
    table: "customer_pos",
    column: "internal_po_no",
  },
  customer_rfq: {
    key: "customer_rfq",
    prefix: "CRFQ",
    table: "customer_rfqs",
    column: "internal_no",
  },
} satisfies Record<string, SeriesSpec>;

export type NumberSeries = keyof typeof SERIES;

/** Zero-padded number, e.g. ("CPO", 2026, 496) → "CPO-2026-000496". */
export function formatDocumentNumber(prefix: string, year: number, seq: number): string {
  return `${prefix}-${year}-${String(seq).padStart(6, "0")}`;
}

/**
 * Allocate the next number of a series. Monotonic, permanent and safe under
 * concurrent callers.
 */
export async function nextDocumentNumber(
  series: NumberSeries,
  year: number = new Date().getFullYear(),
  handle: NumberingHandle = db as unknown as NumberingHandle,
): Promise<string> {
  const spec: SeriesSpec = SERIES[series];
  if (!spec) throw new Error(`Unknown document series: ${series}`);
  if (!Number.isInteger(year) || year < 2000 || year > 9999) {
    throw new Error(`Invalid numbering year: ${year}`);
  }

  const pattern = `${spec.prefix}-${year}-`;
  const column = sql.raw(`"${spec.column}"`);
  const table = sql.raw(`"${spec.table}"`);
  // "CPO-2026-" is 9 characters, so the sequence starts at 10.
  const suffixFrom = sql.raw(String(pattern.length + 1));
  const existingPattern = `${pattern}%`;
  const existingExact = `^${pattern}[0-9]+$`;

  const query = sql`
    INSERT INTO document_number_sequences ("series", "year", "last_value")
    SELECT ${spec.key}, ${year},
           GREATEST(
             COALESCE((
               SELECT MAX(CAST(SUBSTRING(${column} FROM ${suffixFrom}) AS BIGINT))
               FROM ${table}
               WHERE ${column} LIKE ${existingPattern}
                 AND ${column} ~ ${existingExact}
             ), 0) + 1,
             1
           )
    ON CONFLICT ("series", "year") DO UPDATE
      SET "last_value" = GREATEST(
            document_number_sequences."last_value" + 1,
            EXCLUDED."last_value"
          ),
          "updated_at" = NOW()
    RETURNING "last_value"
  `;

  const result = await handle.execute(query);
  const rows = (result as { rows?: unknown[] } | undefined)?.rows;
  const first = Array.isArray(rows) ? (rows[0] as { last_value?: unknown } | undefined) : undefined;
  const seq = Number(first?.last_value);
  if (!Number.isInteger(seq) || seq < 1) {
    // Never hand out a malformed number: a silent "CPO-2026-000NaN" would put
    // two records on the same broken number and lose the counter's meaning.
    throw new Error(
      `تعذّر توليد رقم مستند (${spec.prefix}-${year}) — لم تُرجع قاعدة البيانات قيمة`,
    );
  }
  return formatDocumentNumber(spec.prefix, year, seq);
}
