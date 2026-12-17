import { describe, it, expect } from "vitest";
import { describeInboundBody } from "../../modules/communications/routes";

/**
 * What the operator SEES in the inbox for a message whose type we do not render.
 *
 * The defect: the fallback wrote our own diagnostic token into the body —
 * `[رسالة من نوع: system]` — so a supplier's reaction or a system notice arrived
 * as literal enum text. The operator replied «الرساله مش واضحه؟» to it, which is
 * the whole problem: a message nobody can read is worse than no message.
 *
 * The rule these pin: NEVER put the raw type in the body, and never claim to
 * have read content we did not read.
 */

type AnyMsg = Parameters<typeof describeInboundBody>[0];

describe("what the inbox shows for an unrendered message type", () => {
  it("does NOT leak the internal type token into the body", () => {
    const msg = {
      type: "system",
      system: { body: "", type: "customer_changed_number" },
    } as unknown as AnyMsg;
    const { body } = describeInboundBody(msg);
    // The exact string that reached a real operator's inbox.
    expect(body).not.toContain("رسالة من نوع");
    expect(body).not.toContain("system");
  });

  it("renders a reaction as a reaction, not as a message type", () => {
    const msg = {
      type: "reaction",
      reaction: { emoji: "👍", message_id: "wamid.X" },
    } as unknown as AnyMsg;
    const { body } = describeInboundBody(msg);
    expect(body).toContain("👍");
    expect(body).not.toContain("reaction");
  });

  it("says a system notice is a system notice", () => {
    const msg = { type: "system", system: { body: "" } } as unknown as AnyMsg;
    const { body } = describeInboundBody(msg);
    expect(body).toContain("رسالة نظام");
  });

  it("does NOT pretend to have read an unsupported message", () => {
    // Meta tells us the type was unknown and gives us NO content. Saying we
    // could not read it is the truth; anything else invents information.
    const msg = { type: "unsupported", unsupported: { type: "poll" } } as unknown as AnyMsg;
    const { body } = describeInboundBody(msg);
    expect(body).toContain("غير مدعوم");
    expect(body).not.toContain("unsupported");
  });

  it("carries Meta's own error code and details when the payload has them", () => {
    // The live payload: type unsupported, error 131051. The code is what tells
    // the operator this is a WhatsApp type limit, not a bug in our app.
    const msg = {
      type: "unsupported",
      unsupported: { type: "poll" },
      errors: [
        {
          code: 131051,
          title: "Unsupported message type",
          details: "Message type is not currently supported",
          error_data: { details: "Message type is currently not supported." },
        },
      ],
    } as unknown as AnyMsg;
    const { body } = describeInboundBody(msg);
    expect(body).toContain("131051");
    expect(body).toContain("Message type is not currently supported");
    expect(body).not.toContain("Unsupported message type");
  });

  it("keeps the Arabic sentence and the English detail on separate lines", () => {
    // One line mixed both directions and the operator read
    // «Message type is currently not — 131051 (كود الخطأ ... supported)»: the
    // bidi algorithm, not our text. Arabic above, detail below.
    const msg = {
      type: "unsupported",
      errors: [
        {
          code: 131051,
          details: "Message type is currently not supported.",
          error_data: { details: "Message type is currently not supported." },
        },
      ],
    } as unknown as AnyMsg;
    const lines = describeInboundBody(msg).body.split("\n");
    expect(lines).toHaveLength(2);
    // The Arabic line carries no Latin text at all, so nothing there can flip.
    expect(lines[0]).not.toMatch(/[A-Za-z]/);
    expect(lines[0]).toContain("غير مدعوم");
    // The detail line opens with the Arabic label, and the English run inside
    // it is wrapped in an LTR isolate so it keeps its order even if the console
    // collapses the newline.
    expect(lines[1]).toContain("131051");
    expect(lines[1]).toContain("\u2066Message type is currently not supported.\u2069");
  });

  it("still puts the detail on its own line when only the code arrived", () => {
    const msg = { type: "unsupported", errors: [{ code: 131051 }] } as unknown as AnyMsg;
    const lines = describeInboundBody(msg).body.split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[1]).toBe("كود الخطأ 131051");
  });

  it("invents no reason when the payload carries no error block", () => {
    const msg = { type: "unsupported", unsupported: { type: "poll" } } as unknown as AnyMsg;
    const { body } = describeInboundBody(msg);
    expect(body).not.toContain("كود الخطأ");
    expect(body).toContain("كنص عادي");
  });

  it("treats Meta's older `unknown` spelling as the same thing", () => {
    // Meta's documented example for a withheld type uses type "unknown".
    const msg = {
      type: "unknown",
      errors: [
        {
          code: 131051,
          details: "Message type is not currently supported",
          title: "Unsupported message type",
        },
      ],
    } as unknown as AnyMsg;
    const { body } = describeInboundBody(msg);
    expect(body).toContain("غير مدعوم");
    expect(body).toContain("131051");
    expect(body).not.toContain("غير مفهومة");
  });

  it("tells the operator what to ask the sender to do", () => {
    const msg = { type: "unsupported" } as unknown as AnyMsg;
    const { body } = describeInboundBody(msg);
    expect(body).toContain("كنص عادي");
    expect(body).toContain("لم يصل");
  });

  it("falls back to something actionable, naming no internal type", () => {
    const msg = { type: "some_future_type" } as unknown as AnyMsg;
    const { body } = describeInboundBody(msg);
    expect(body).not.toContain("some_future_type");
    expect(body).toContain("غير مفهومة");
  });
});
