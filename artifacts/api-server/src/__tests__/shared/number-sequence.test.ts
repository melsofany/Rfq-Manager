import { describe, it, expect, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import { formatDocumentNumber, nextDocumentNumber } from "../../shared/number-sequence";

/** A handle that records the statement it was handed and answers with `rows`. */
function counterHandle(rows: unknown[]) {
  const queries: any[] = [];
  const execute = vi.fn(async (query: any) => {
    queries.push(query);
    return { rows };
  });
  return { execute, queries };
}

// Render the drizzle SQL the helper built into the statement Postgres would see.
function statementOf(query: any): { sql: string; params: unknown[] } {
  return new PgDialect().sqlToQuery(query);
}

describe("formatDocumentNumber", () => {
  it("pads the sequence to six digits", () => {
    expect(formatDocumentNumber("CPO", 2026, 496)).toBe("CPO-2026-000496");
    expect(formatDocumentNumber("CRFQ", 2026, 1)).toBe("CRFQ-2026-000001");
    expect(formatDocumentNumber("CRFQ", 2026, 123456)).toBe("CRFQ-2026-123456");
  });
});

describe("nextDocumentNumber", () => {
  it("returns the counter's value, formatted for the series and year", async () => {
    const handle = counterHandle([{ last_value: "497" }]);
    const no = await nextDocumentNumber("customer_po", 2026, handle);
    expect(no).toBe("CPO-2026-000497");
    expect(handle.execute).toHaveBeenCalledTimes(1);
  });

  it("allocates with ONE atomic upsert — no read-then-write window", async () => {
    // The whole defect was that the number was read (MAX) and then written in a
    // separate step: a delete freed the number and two saves read the same MAX.
    // The allocation must stay a single statement, so a refactor back to
    // select-then-insert fails here.
    const handle = counterHandle([{ last_value: "2" }]);
    await nextDocumentNumber("customer_po", 2026, handle);
    expect(handle.execute).toHaveBeenCalledTimes(1);
    const { sql, params } = statementOf(handle.queries[0]);
    expect(sql.trim().toUpperCase().startsWith("INSERT INTO DOCUMENT_NUMBER_SEQUENCES")).toBe(true);
    expect(sql).toMatch(/ON CONFLICT/i);
    expect(sql).toMatch(/DO UPDATE/i);
    expect(sql).toMatch(/RETURNING/i);
    expect(params).toContain("customer_po");
    expect(params).toContain(2026);
  });

  it("keeps the counter monotonic when it already exists (GREATEST, never a decrement)", async () => {
    const handle = counterHandle([{ last_value: "9" }]);
    await nextDocumentNumber("customer_po", 2026, handle);
    const { sql } = statementOf(handle.queries[0]);
    expect(sql).toMatch(
      /GREATEST\(\s*document_number_sequences\."last_value" \+ 1,\s*EXCLUDED\."last_value"/i,
    );
  });

  it("seeds the counter from the numbers already in the series' table", async () => {
    const po = counterHandle([{ last_value: "1" }]);
    await nextDocumentNumber("customer_po", 2026, po);
    const poSql = statementOf(po.queries[0]).sql;
    expect(poSql).toContain('"customer_pos"');
    expect(poSql).toContain('"internal_po_no"');

    const rfq = counterHandle([{ last_value: "1" }]);
    await nextDocumentNumber("customer_rfq", 2026, rfq);
    const rfqSql = statementOf(rfq.queries[0]).sql;
    expect(rfqSql).toContain('"customer_rfqs"');
    expect(rfqSql).toContain('"internal_no"');
  });

  it("numbers customer RFQs in their own series", async () => {
    const handle = counterHandle([{ last_value: 5 }]);
    expect(await nextDocumentNumber("customer_rfq", 2026, handle)).toBe("CRFQ-2026-000005");
  });

  it("throws instead of handing out a malformed number when the counter returns nothing", async () => {
    const handle = counterHandle([]);
    await expect(nextDocumentNumber("customer_po", 2026, handle)).rejects.toThrow(
      /تعذّر توليد رقم/,
    );
  });

  it("rejects a year that cannot belong to a number", async () => {
    const handle = counterHandle([{ last_value: 1 }]);
    await expect(nextDocumentNumber("customer_po", 26, handle)).rejects.toThrow(
      /Invalid numbering year/,
    );
    expect(handle.execute).not.toHaveBeenCalled();
  });
});
