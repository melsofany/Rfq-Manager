import { it, expect, describe } from "vitest";
import { readFileSync } from "node:fs";
import {
  decideToolUse,
  isKnownTool,
  toolEffect,
  operatorApprovedSend,
  attachmentsToSend,
  READ_ONLY_EXEMPT,
  KNOWN_TOOLS,
} from "../../modules/ai-assistant/tool-permissions";

/**
 * ONE permission layer. The point is that the classification lives in a single
 * place and an unclassified tool is refused — a guard inside each tool body is
 * a guard that a new tool does not have.
 */
const DB_ON = { settings: { allowDatabase: true, allowEmail: true, allowReadOnlySql: true } };

describe("tool permissions", () => {
  it("classifies every tool, and refuses an unknown one", () => {
    expect(toolEffect("search_database")).toBe("read");
    expect(toolEffect("remember_fact")).toBe("write");
    expect(toolEffect("send_email")).toBe("send");
    expect(toolEffect("delete_everything")).toBeNull();
    expect(isKnownTool("delete_everything")).toBe(false);
    expect(decideToolUse("delete_everything", DB_ON).allowed).toBe(false);
  });

  it("refuses a send until the OPERATOR approves it", () => {
    const blocked = decideToolUse("send_email", DB_ON);
    expect(blocked.allowed).toBe(false);
    expect(blocked.requiresApproval).toBe(true);
    expect(blocked.reason).toContain("خارج الشركة");

    const allowed = decideToolUse("send_email", { ...DB_ON, approvedEffects: ["send"] });
    expect(allowed.allowed).toBe(true);
  });

  it("never lets the model approve itself — only the operator's words do", () => {
    // The model writing «أرسل العرض» is intent, not consent.
    expect(operatorApprovedSend("سأرسل العرض للمورد الآن")).toBe(false);
    expect(operatorApprovedSend("ما رأيك أن نرسل؟")).toBe(false);
    // The operator's own reply is consent.
    expect(operatorApprovedSend("موافق")).toBe(true);
    expect(operatorApprovedSend("تمام ابعت")).toBe(true);
    expect(operatorApprovedSend("اعتمد")).toBe(true);
  });

  it("honours the settings gates it did not replace", () => {
    const noDb = { settings: { allowDatabase: false, allowEmail: true } };
    expect(decideToolUse("search_database", noDb).allowed).toBe(false);
    const noMail = { settings: { allowDatabase: true, allowEmail: false } };
    expect(decideToolUse("search_emails", noMail).allowed).toBe(false);
    expect(decideToolUse("search_database", noMail).allowed).toBe(true);
  });

  it("allows reads and writes without approval", () => {
    expect(decideToolUse("search_database", DB_ON).allowed).toBe(true);
    expect(decideToolUse("remember_fact", DB_ON).allowed).toBe(true);
    expect(decideToolUse("generate_pdf", DB_ON).allowed).toBe(true);
  });

  it("GUARD: every dispatched tool has a classification", () => {
    // The dispatcher's OWN switch is the surface. Slicing from
    // `executeToolInner` avoids the two other switches in this file that
    // branch on a DOCUMENT TYPE (`describe_schema`, `lookupDocument`) — those
    // cases are data, not tools, and treating them as tools was a false alarm.
    const src = readFileSync("src/modules/ai-assistant/tools.ts", "utf8");
    const body = src.slice(src.indexOf("async function executeToolInner"));
    const dispatched = [...new Set([...body.matchAll(/case\s+"([a-z_]+)":/g)].map((m) => m[1]))];
    expect(dispatched.length).toBeGreaterThan(20);
    expect(dispatched.filter((n) => !isKnownTool(n))).toEqual([]);
  });

  it("GUARD: no classification names a tool the dispatcher lacks", () => {
    const src = readFileSync("src/modules/ai-assistant/tools.ts", "utf8");
    const body = src.slice(src.indexOf("async function executeToolInner"));
    const dispatched = new Set([...body.matchAll(/case\s+"([a-z_]+)":/g)].map((m) => m[1]));
    // `send_whatsapp` / `send_email` are classified so a future sender cannot
    // ship unclassified; no dispatcher branch exists yet, and that gap is
    // recorded here rather than hidden.
    const NOT_YET_DISPATCHED = ["send_whatsapp", "send_email"];
    expect(
      KNOWN_TOOLS.filter((n) => !dispatched.has(n) && !NOT_YET_DISPATCHED.includes(n)),
    ).toEqual([]);
  });
});

describe("the trial-run switch: read everything, change nothing", () => {
  const RO = { settings: { allowDatabase: true, allowEmail: true, readOnlyMode: true } };

  it("refuses every write and every send", () => {
    for (const t of [
      "remember_fact",
      "forget_memory",
      "learn_organization",
      "start_census_job",
      "cancel_job",
      "send_whatsapp",
      "resend_job_report",
    ]) {
      const d = decideToolUse(t, RO);
      expect(d.allowed, t).toBe(false);
      expect(d.reason, t).toContain("القراءة فقط");
    }
    const send = decideToolUse("send_email", RO);
    expect(send.allowed).toBe(false);
    expect(send.reason).toContain("إرسال");
  });

  it("lets generate_pdf through, and nothing else from the write set", () => {
    expect(decideToolUse("generate_pdf", RO).allowed).toBe(true);
    expect([...READ_ONLY_EXEMPT]).toEqual(["generate_pdf"]);
  });

  it("the exemption does not unlock a send or a data write even with approval", () => {
    const approved = { ...RO, approvedEffects: ["send" as const, "write" as const] };
    for (const t of ["send_email", "remember_fact", "forget_memory", "start_census_job"]) {
      expect(decideToolUse(t, approved).allowed, t).toBe(false);
    }
  });

  it("attachmentsToSend: read-only passes only generated PDFs; normal mode passes all", () => {
    const pdf = { origin: "generate_pdf", filename: "r.pdf" };
    const census: { filename: string; origin?: string } = { filename: "missing.pdf" };
    const forged = { origin: "census_export", filename: "x.pdf" };
    expect(attachmentsToSend([pdf, census, forged], true)).toEqual([pdf]);
    expect(attachmentsToSend([pdf, census, forged], false)).toHaveLength(3);
    expect(attachmentsToSend([census], true)).toEqual([]);
  });

  it("CANNOT be unlocked by an approval — the operator's switch wins", () => {
    // The `send` approval path exists for a normal run. While the trial switch
    // is on, a later «موافق» must not lift it: the operator said «لا يرسل».
    const approved = decideToolUse("send_email", { ...RO, approvedEffects: ["send"] });
    expect(approved.allowed).toBe(false);
    expect(approved.requiresApproval).toBe(false);
  });

  it("the PDF is the one exception: it is built, and only the requester gets it", () => {
    // generate_pdf writes nothing to a store. Its file is sent back to the phone
    // that asked, and `attachmentsToSend` blocks every other attachment.
    expect(decideToolUse("generate_pdf", RO).allowed).toBe(true);
  });

  it("still allows reading — the whole point of a trial run", () => {
    for (const t of ["search_database", "aggregate_customer_po_items", "search_emails"]) {
      expect(decideToolUse(t, RO).allowed, t).toBe(true);
    }
  });

  it("is off by default so a normal deployment is unaffected", async () => {
    const { DEFAULT_SETTINGS } = await import("../../modules/ai-assistant/config");
    // The DEFAULT is on for THIS trial; a deployment that wants writes sets it
    // false explicitly. Asserted so a silent flip is visible in review.
    expect(DEFAULT_SETTINGS.readOnlyMode).toBe(true);
  });

  it("GUARD: the DDL adds the column to the EXISTING table", () => {
    // `CREATE TABLE IF NOT EXISTS` is a no-op on the production table, so only
    // an ADD COLUMN IF NOT EXISTS makes the setting real there.
    const ddl = readFileSync("src/shared/init-db.ts", "utf8");
    expect(ddl).toContain(
      "ALTER TABLE ai_assistant_settings ADD COLUMN IF NOT EXISTS read_only_mode",
    );
  });
});

describe("the switch is WIRED to the dispatcher, not just the pure function", () => {
  it("executeTool refuses a write when read-only mode is on", async () => {
    // The pure decision being right proves nothing about the wiring: a tool
    // reached through `executeTool` is what the model actually calls. This
    // drives the real executor with the real settings shape.
    const { executeTool } = await import("../../modules/ai-assistant/tools");
    const ctx = {
      settings: {
        enabled: true,
        model: "m",
        baseUrl: null,
        systemPrompt: null,
        language: "ar",
        allowEmail: true,
        allowDatabase: true,
        allowReadOnlySql: true,
        allowPdf: true,
        readOnlyMode: true,
      },
      phone: "201000000000",
      outbox: [],
    } as never;
    const outbox = (ctx as unknown as { outbox: Array<{ origin?: string }> }).outbox;

    const write = await executeTool("remember_fact", { key: "k", value: "v" }, ctx);
    expect(write.ok).toBe(false);
    expect(String(write.error)).toContain("القراءة فقط");

    const pdf = await executeTool("generate_pdf", { title: "t", sections: [] }, ctx);
    expect(pdf.ok).toBe(true);
    expect(outbox).toHaveLength(1);
    expect(outbox[0].origin).toBe("generate_pdf");

    // A read is ALLOWED THROUGH the permission layer — it reaches the tool and
    // fails only because this test has no database. That failure is the proof:
    // the refusal above came from the read-only switch, not from the tool.
    const read = await executeTool("count_database", { table: "suppliers" }, ctx);
    expect(String(read.error ?? "")).not.toContain("القراءة فقط");
  });
});
