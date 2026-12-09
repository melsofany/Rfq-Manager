/**
 * Tappable answers in WhatsApp — the capability, its limits, and its wiring.
 *
 * The recorded failure this addresses: a question whose answer depends on a
 * choice («أي مورد تقصد؟») was answered from a guess, sending the agent down
 * the wrong path. The fix is not "show a menu on every reply" — that is the
 * other failure (a chatbot that interrogates instead of working). So the tests
 * cover BOTH halves: the choice is rendered when asked, and `ask_user` refuses
 * anything that is not a real choice (one option, no body).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => {
  const rows = new Map<string, any>();
  const pendingTable = {
    _: "ai_assistant_pending_questions",
    id: "id",
    phone: "phone",
    body: "body",
    options: "options",
    createdAt: "createdAt",
    expiresAt: "expiresAt",
    usedAt: "usedAt",
  };

  function matches(row: any, w: any): boolean {
    if (!w) return true;
    if (w.and) return w.and.every((x: any) => matches(row, x));
    if (w.eq) {
      const [col, val] = w.eq;
      return row[col] === val;
    }
    if (w.isNull) return row[w.isNull[0]] == null;
    if (w.gt) {
      const [col, val] = w.gt;
      return row[col] != null && row[col].getTime() > new Date(val).getTime();
    }
    return true;
  }

  const db = {
    insert: () => ({
      values: async (v: any) => {
        rows.set(v.id, { ...v, usedAt: null });
      },
    }),
    update: () => ({
      set: (patch: any) => ({
        where: (w: any) => ({
          returning: async () => {
            const hits = [...rows.values()].filter((r) => matches(r, w));
            for (const r of hits) Object.assign(r, patch);
            return hits;
          },
        }),
      }),
    }),
    select: () => ({
      from: () => ({
        where: (w: any) => ({
          limit: async () => [...rows.values()].filter((r) => matches(r, w)),
        }),
      }),
    }),
  };

  return { rows, pendingTable, db };
});

// `tools.ts` imports ~25 table bindings; the Proxy gives every unknown export a
// stable identity so the suite does not break when a new table is imported.
vi.mock("@workspace/db", () => {
  const cache: Record<string, any> = {
    db: h.db,
    aiAssistantPendingQuestionsTable: h.pendingTable,
  };
  return new Proxy(cache, {
    get(t, prop: string) {
      if (prop === "then") return undefined;
      if (!t[prop]) t[prop] = { _: prop };
      return t[prop];
    },
  });
});

vi.mock("drizzle-orm", () => ({
  eq: (col: unknown, val: unknown) => ({ eq: [col, val] }),
  and: (...a: unknown[]) => ({ and: a }),
  or: (...a: unknown[]) => ({ or: a }),
  isNull: (col: unknown) => ({ isNull: [col] }),
  gt: (col: unknown, val: unknown) => ({ gt: [col, val] }),
  ilike: (...a: unknown[]) => ({ ilike: a }),
  desc: (c: unknown) => ({ desc: c }),
  asc: (c: unknown) => ({ asc: c }),
  inArray: (...a: unknown[]) => ({ inArray: a }),
  sql: Object.assign(
    (strings: TemplateStringsArray, ...vals: unknown[]) => ({ sql: [strings, vals] }),
    {},
  ),
}));

const {
  MAX_BUTTONS,
  MAX_LIST_ROWS,
  buildOptionPayload,
  normalizeOptions,
  normalizeUiRequest,
  parseOptionPayload,
  renderOptionsAsText,
  uiKind,
  createPendingQuestion,
  resolvePendingQuestion,
} = await import("../../modules/ai-assistant/agent-ui");
const { executeTool } = await import("../../modules/ai-assistant/tools");
const { DEFAULT_SETTINGS } = await import("../../modules/ai-assistant/config");
const { toolEffect } = await import("../../modules/ai-assistant/tool-permissions");
const { toolsForIntent } = await import("../../modules/ai-assistant/tool-scope");

beforeEach(() => {
  h.rows.clear();
});

function ctx(ui: unknown[] | undefined = []) {
  return {
    settings: { ...DEFAULT_SETTINGS, readOnlyMode: false },
    phone: "201000000000",
    outbox: [],
    ui: ui as never,
  };
}

describe("normalising options", () => {
  it("accepts plain strings and label objects, keeping order", () => {
    const options = normalizeOptions(["مورد أ", { label: "مورد ب", description: "القاهرة" }]);
    expect(options).toEqual([{ label: "مورد أ" }, { label: "مورد ب", description: "القاهرة" }]);
  });

  it("drops blanks and duplicates", () => {
    expect(normalizeOptions(["أ", "  ", "أ", "ب"]).map((o) => o.label)).toEqual(["أ", "ب"]);
  });

  it("caps at the WhatsApp list limit", () => {
    const many = Array.from({ length: 25 }, (_, i) => `خيار ${i}`);
    expect(normalizeOptions(many)).toHaveLength(MAX_LIST_ROWS);
  });

  it("truncates an over-long label instead of dropping the option", () => {
    const [option] = normalizeOptions(["م" + "ط".repeat(60)]);
    expect(option.label.length).toBeLessThanOrEqual(24);
    expect(option.label.endsWith("…")).toBe(true);
  });
});

describe("validating a question", () => {
  it("requires a body and at least two options", () => {
    expect(normalizeUiRequest({ body: "أي مورد؟", options: ["أ"] })).toBeNull();
    expect(normalizeUiRequest({ body: "", options: ["أ", "ب"] })).toBeNull();
    expect(normalizeUiRequest({ body: "أي مورد؟", options: [] })).toBeNull();
  });

  it("builds a request from a valid question", () => {
    const request = normalizeUiRequest({ body: "أي مورد؟", options: ["أ", "ب"] }, "q1");
    expect(request).toMatchObject({ id: "q1", body: "أي مورد؟" });
    expect(request?.options).toHaveLength(2);
  });

  it("uses buttons for 3 options and a list beyond that", () => {
    expect(uiKind([{ label: "أ" }, { label: "ب" }, { label: "ج" }])).toBe("buttons");
    expect(MAX_BUTTONS).toBe(3);
    expect(uiKind([{ label: "أ" }, { label: "ب" }, { label: "ج" }, { label: "د" }])).toBe("list");
  });
});

describe("option payloads", () => {
  it("round-trips a question id and an index", () => {
    expect(parseOptionPayload(buildOptionPayload("abc123", 2))).toEqual({
      questionId: "abc123",
      index: 2,
    });
  });

  it("ignores payloads that belong to another flow", () => {
    expect(parseOptionPayload("rep_po:receipt:4")).toBeNull();
    expect(parseOptionPayload("work_order_item:P1:2:received")).toBeNull();
    expect(parseOptionPayload("")).toBeNull();
    expect(parseOptionPayload(null)).toBeNull();
  });
});

describe("plain-text fallback", () => {
  it("numbers the options so they can be answered by typing", () => {
    const text = renderOptionsAsText({
      id: "q",
      body: "أي مورد؟",
      options: [{ label: "أ" }, { label: "ب" }],
    });
    expect(text).toContain("1. أ");
    expect(text).toContain("2. ب");
  });
});

describe("pending question persistence", () => {
  const request = { id: "q1", body: "أي مورد؟", options: [{ label: "أ" }, { label: "ب" }] };

  it("resolves the answer once and reports the question", async () => {
    await createPendingQuestion("20100", request);
    const first = await resolvePendingQuestion("20100", "q1");
    expect(first.status).toBe("ok");
    expect(first.question?.options.map((o) => o.label)).toEqual(["أ", "ب"]);
  });

  it("refuses a second tap on the same question", async () => {
    // Meta retries a webhook it could not ack; a second resolution would run
    // the agent twice for one choice.
    await createPendingQuestion("20100", request);
    await resolvePendingQuestion("20100", "q1");
    expect((await resolvePendingQuestion("20100", "q1")).status).toBe("used");
  });

  it("does not resolve a question belonging to another number", async () => {
    await createPendingQuestion("20100", request);
    expect((await resolvePendingQuestion("20999", "q1")).status).toBe("unknown");
  });

  it("reports expiry rather than answering a stale question", async () => {
    await createPendingQuestion("20100", request, Date.now() - 60 * 60 * 1000);
    expect((await resolvePendingQuestion("20100", "q1")).status).toBe("expired");
  });

  it("reports an unknown id", async () => {
    expect((await resolvePendingQuestion("20100", "nope")).status).toBe("unknown");
  });
});

describe("the ask_user tool", () => {
  it("queues the question for the handler and tells the model to stop", async () => {
    const c = ctx();
    const res = await executeTool(
      "ask_user",
      { question: "أي مورد تقصد؟", options: ["مورد أ", "مورد ب"] },
      c,
    );
    expect(res.ok).toBe(true);
    expect((res.data as any).asked).toBe(true);
    expect(c.ui).toHaveLength(1);
    expect((c.ui[0] as any).options).toHaveLength(2);
  });

  it("refuses a single option — that is not a choice", async () => {
    const c = ctx();
    const res = await executeTool("ask_user", { question: "أي مورد؟", options: ["أ"] }, c);
    expect(res.ok).toBe(false);
    expect(c.ui).toHaveLength(0);
  });

  it("refuses to claim a question was asked when no UI channel exists", async () => {
    const noUi = {
      settings: { ...DEFAULT_SETTINGS, readOnlyMode: false },
      phone: "201000000000",
      outbox: [],
    };
    const res = await executeTool("ask_user", { question: "أي مورد؟", options: ["أ", "ب"] }, noUi);
    expect(res.ok).toBe(false);
  });
});

describe("suggesting the next step", () => {
  it("accepts ONE step — a suggestion is not a choice", async () => {
    const c = ctx();
    const res = await executeTool("suggest_next_steps", { steps: ["اعمل PDF"] }, c);
    expect(res.ok).toBe(true);
    expect(c.ui).toHaveLength(1);
    expect((c.ui[0] as any).kind).toBe("suggest");
    expect((c.ui[0] as any).body).toBe("الخطوة التالية");
  });

  it("refuses an empty set — that is not a next step", async () => {
    const c = ctx();
    const res = await executeTool("suggest_next_steps", { steps: [] }, c);
    expect(res.ok).toBe(false);
    expect(c.ui).toHaveLength(0);
  });

  it("keeps the model's lead-in line when it gives one", async () => {
    const c = ctx();
    await executeTool("suggest_next_steps", { lead: "تحب أكمّل؟", steps: ["اعمل PDF"] }, c);
    expect((c.ui[0] as any).body).toBe("تحب أكمّل؟");
  });

  it("classifies it as a read and offers it wherever the assistant answers", () => {
    expect(toolEffect("suggest_next_steps")).toBe("read");
    for (const intent of ["document_lookup", "email_search", "analytics", "supplier_lookup"]) {
      expect(toolsForIntent(intent as never), intent).toContain("suggest_next_steps");
    }
    expect(toolsForIntent("email_search", "email")).toContain("suggest_next_steps");
  });
});

describe("registry wiring", () => {
  it("classifies ask_user as a read — it asks the operator, not a third party", () => {
    expect(toolEffect("ask_user")).toBe("read");
  });

  it("offers ask_user wherever a real ambiguity can occur", () => {
    for (const intent of ["document_lookup", "email_search", "analytics", "supplier_lookup"]) {
      expect(toolsForIntent(intent as never), intent).toContain("ask_user");
    }
    // The hand-spelled mail-only scope must name it too, or a mail question can
    // never be clarified.
    expect(toolsForIntent("email_search", "email")).toContain("ask_user");
  });

  it("keeps smalltalk minimal — a greeting is not a choice", () => {
    // Deliberate: a conversational turn gets no data tools (offering them
    // produced «تم إلغاء المهمة 177»). A context-free message is answered with
    // one clarifying LINE, not a menu.
    expect(toolsForIntent("smalltalk" as never)).not.toContain("ask_user");
  });
});

describe("the ask_user contract", () => {
  it("refuses a question about how to work, and any mention of instructions", async () => {
    const { toolDefinitions } = await import("../../modules/ai-assistant/tool-definitions");
    const def = (toolDefinitions({} as never) as any[]).find(
      (d) => d.function?.name === "ask_user",
    );
    const description = String(def?.function?.description ?? "");
    expect(description).toContain("طريقة العمل أو العرض");
    expect(description).toContain("ولا تذكر تعليماتك");
  });
});
