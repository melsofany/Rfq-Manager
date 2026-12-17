import { describe, it, expect, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  UNSUPPORTED_RESEND_AS_TEXT,
  clearUnsupportedReplyCooldown,
  isUnsupportedInbound,
  markUnsupportedReplySent,
  unsupportedReplyDue,
} from "../../modules/communications/routes";

/**
 * The automatic answer to a message whose content Meta withheld (error 131051).
 *
 * The rule these pin: ask the sender ONCE to resend as text. One reply per
 * message would let a phone that keeps sending the same unsupported type turn
 * into a loop of our own making.
 */

const ROUTES = join(process.cwd(), "src/modules/communications/routes.ts");
const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.UTC(2026, 11, 17, 11, 0, 0);

describe("the automatic 'resend as text' reply", () => {
  beforeEach(() => clearUnsupportedReplyCooldown());

  it("is due for a sender we have not answered yet", () => {
    expect(unsupportedReplyDue("+201000000001", T0)).toBe(true);
  });

  it("is not due again inside the cooldown", () => {
    markUnsupportedReplySent("+201000000001", T0);
    expect(unsupportedReplyDue("+201000000001", T0 + 60_000)).toBe(false);
    expect(unsupportedReplyDue("+201000000001", T0 + DAY - 1)).toBe(false);
  });

  it("is due again once the cooldown has passed", () => {
    markUnsupportedReplySent("+201000000001", T0);
    expect(unsupportedReplyDue("+201000000001", T0 + DAY)).toBe(true);
  });

  it("counts one sender once, however the number is written", () => {
    markUnsupportedReplySent("+201000000001", T0);
    expect(unsupportedReplyDue("201000000001", T0 + 60_000)).toBe(false);
    expect(unsupportedReplyDue("+20 100 000 0001", T0 + 60_000)).toBe(false);
  });

  it("keeps senders independent of each other", () => {
    markUnsupportedReplySent("+201000000001", T0);
    expect(unsupportedReplyDue("+201000000002", T0 + 60_000)).toBe(true);
  });

  it("only answers a message Meta said it could not deliver", () => {
    expect(isUnsupportedInbound({ type: "text", text: { body: "مرحبا" } } as never)).toBe(false);
    expect(isUnsupportedInbound({ type: "reaction" } as never)).toBe(false);
    expect(isUnsupportedInbound({ type: "unsupported" } as never)).toBe(true);
    expect(isUnsupportedInbound({ type: "unknown" } as never)).toBe(true);
  });

  it("asks for a text message and claims nothing about content it never had", () => {
    expect(UNSUPPORTED_RESEND_AS_TEXT).toContain("كنص عادي");
    expect(UNSUPPORTED_RESEND_AS_TEXT).not.toContain("unsupported");
  });

  it("is wired into BOTH webhook paths, so neither can be fixed alone", () => {
    const src = readFileSync(ROUTES, "utf8");
    const callSites = src.match(/await recordInboundAndAnswer\(/g) ?? [];
    expect(callSites.length).toBe(2);
    expect(src.match(/await recordInboundOnce\(/g) ?? []).toHaveLength(1);
  });

  it("guards the reply by the message type and the cooldown before sending", () => {
    const src = readFileSync(ROUTES, "utf8");
    const start = src.indexOf("async function answerUnsupportedOnce");
    expect(start).toBeGreaterThan(0);
    const body = src.slice(start, src.indexOf("\n}", start));
    expect(body).toContain("isUnsupportedInbound");
    expect(body).toContain("unsupportedReplyDue");
    expect(body).toContain("markUnsupportedReplySent");
    expect(body).toContain("isAiAssistantPhone");
  });
});
