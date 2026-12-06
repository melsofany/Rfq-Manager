/**
 * The reply sanitizer must strip MECHANISM and leave CONTENT alone.
 *
 * Live regression: the model answered with a markdown table and the operator
 * received it as `<EDC> 77 <402>` — the ASCII `|` was being read as DeepSeek's
 * full-width control marker (U+FF5C), so every table the model wrote came out
 * as angle-bracket fragments. The numbers were still there; the structure was
 * gone, which is exactly the "data floating into each other" the operator
 * reported.
 */
import { describe, it, expect } from "vitest";
import { sanitizeAssistantReply, hadToolMarkup } from "../../modules/ai-assistant/reply-sanitize";

describe("markdown tables survive the sanitizer", () => {
  it("keeps the live table byte-for-byte", () => {
    const table = [
      "| العميل | عدد الطلبات | عدد البنود |",
      "|---|---|---|",
      "| EDC | 77 | 402 |",
      "| Roinworld | 1 | 2 |",
      "| **الإجمالي** | **79** | **405** |",
    ].join("\n");
    expect(sanitizeAssistantReply(table)).toBe(table);
  });

  it("does not report a table as tool markup", () => {
    expect(hadToolMarkup("| EDC | 77 | 402 |")).toBe(false);
  });

  it("keeps a pipe used as ordinary punctuation", () => {
    expect(sanitizeAssistantReply("المدة: 3 أيام | التكلفة: 500")).toBe(
      "المدة: 3 أيام | التكلفة: 500",
    );
  });
});

describe("real control markers are still removed", () => {
  it("strips the full-width marker in the shape production leaked", () => {
    // The recorded live leak: the model wrote the marker with U+FF5C and the
    // operator read the arguments as if they were the answer.
    const leaked = "2026-08-01</｜｜parameter>\nEZQ 20/4</｜｜parameter>\nrfq";
    const out = sanitizeAssistantReply(leaked);
    expect(out).not.toContain("｜");
    expect(out).not.toContain("parameter");
    expect(out).toContain("EZQ 20/4");
  });

  it("strips a bare full-width marker pair", () => {
    const out = sanitizeAssistantReply("جاري البحث ｜｜tool_calls｜｜ EZQ");
    expect(out).not.toContain("｜");
    expect(out).not.toContain("tool_calls");
    expect(out).toContain("جاري البحث");
  });

  it("strips the ASCII bare marker when the word is a real marker name", () => {
    const out = sanitizeAssistantReply("جاري البحث ||tool_calls|| EZQ");
    expect(out).not.toContain("||");
    expect(out).not.toContain("tool_calls");
  });

  it("removes a tool-call fence with its body", () => {
    const leaked =
      'سأبحث<tool_calls><invoke name="search_database">{"q":"PO"}</invoke></tool_calls>';
    const out = sanitizeAssistantReply(leaked);
    expect(out).toBe("سأبحث");
    expect(hadToolMarkup(leaked)).toBe(true);
  });
});
