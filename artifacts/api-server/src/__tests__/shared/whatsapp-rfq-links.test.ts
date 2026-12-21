/**
 * The rules that decide which RFQ a WhatsApp message is about.
 *
 * The failure this guards against is a link that reads as certain when it is a
 * guess: an operator looking at «the supplier replied» must be able to tell a
 * request number printed in the message from a reply that merely followed the
 * last send. Both are useful; only one is a fact. So the confidence is part of
 * the rule and is asserted here, not left to the caller.
 */
import { describe, it, expect } from "vitest";
import {
  decideInboundLink,
  rfqNoFromBody,
  REPLY_WINDOW_DAYS,
} from "../../shared/whatsapp-rfq-link";

const at = (iso: string) => new Date(iso);
const DAY = 24 * 60 * 60 * 1000;

describe("rfqNoFromBody", () => {
  it("reads the number from the RFQ send body", () => {
    expect(
      rfqNoFromBody(
        "[RFQ CRQ-2026-000282] تم إرسال طلب عرض السعر — https://cortoba-rfq.onrender.com/q/abc",
      ),
    ).toBe("CRQ-2026-000282");
  });

  it("reads the number from the PDF record body", () => {
    expect(rfqNoFromBody("[PDF] RFQ-CRQ-2026-000424.pdf — طلب عرض سعر")).toBe("CRQ-2026-000424");
  });

  it("normalises case", () => {
    expect(rfqNoFromBody("crq-2026-000282")).toBe("CRQ-2026-000282");
  });

  it("answers null for a message that names no request", () => {
    expect(rfqNoFromBody("تمام")).toBeNull();
    expect(rfqNoFromBody("[أمر شراء PDF: PO-2026-000015]")).toBeNull();
    expect(rfqNoFromBody(null)).toBeNull();
  });

  it("takes the first number when a body carries two", () => {
    expect(rfqNoFromBody("CRQ-2026-000001 ثم CRQ-2026-000002")).toBe("CRQ-2026-000001");
  });
});

describe("decideInboundLink", () => {
  const message = at("2026-12-10T09:00:00Z");

  it("follows the message it quotes, even outside the reply window", () => {
    const decision = decideInboundLink({
      at: message,
      quotedRfqId: 42,
      sends: [{ at: at("2026-09-01T09:00:00Z"), rfqId: 7 }],
    });
    expect(decision).toEqual({ rfqId: 42, method: "quoted", confidence: "exact" });
  });

  it("links a reply that follows a single send", () => {
    const decision = decideInboundLink({
      at: message,
      sends: [{ at: at("2026-12-08T09:00:00Z"), rfqId: 7 }],
    });
    expect(decision).toEqual({ rfqId: 7, method: "reply_to_last_send", confidence: "high" });
  });

  it("keeps the last send but marks it probable when several requests went out that week", () => {
    const decision = decideInboundLink({
      at: message,
      sends: [
        { at: at("2026-12-06T09:00:00Z"), rfqId: 7 },
        { at: at("2026-12-09T09:00:00Z"), rfqId: 8 },
      ],
    });
    expect(decision).toEqual({ rfqId: 8, method: "reply_to_last_send", confidence: "medium" });
  });

  it("stays certain when the same request was sent twice", () => {
    const decision = decideInboundLink({
      at: message,
      sends: [
        { at: at("2026-12-06T09:00:00Z"), rfqId: 7 },
        { at: at("2026-12-09T09:00:00Z"), rfqId: 7 },
      ],
    });
    expect(decision?.confidence).toBe("high");
  });

  it("refuses to link a message older than the reply window", () => {
    const old = new Date(message.getTime() - (REPLY_WINDOW_DAYS + 1) * DAY);
    expect(decideInboundLink({ at: message, sends: [{ at: old, rfqId: 7 }] })).toBeNull();
  });

  it("links nothing when the number was never sent a request", () => {
    expect(decideInboundLink({ at: message, sends: [] })).toBeNull();
  });

  it("ignores sends that happened after the message", () => {
    expect(
      decideInboundLink({
        at: message,
        sends: [{ at: new Date(message.getTime() + DAY), rfqId: 7 }],
      }),
    ).toBeNull();
  });

  it("does not treat a send at the same instant as something it answers", () => {
    expect(decideInboundLink({ at: message, sends: [{ at: message, rfqId: 7 }] })).toBeNull();
  });
});
