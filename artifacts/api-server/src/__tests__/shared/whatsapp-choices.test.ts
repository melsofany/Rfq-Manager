/**
 * The transport shape of a tappable question.
 *
 * Meta rejects an over-limit title, a 4th reply button and an empty list — and
 * a rejected interactive send is INVISIBLE to the operator: they asked a
 * question and simply never receive it. So the shape is asserted against the
 * REAL message classes (only the HTTP client is stubbed), not against a mock of
 * our own builders.
 */
import { describe, it, expect, vi } from "vitest";

process.env.WHATSAPP_PHONE_NUMBER_ID = "1234567890";
process.env.WHATSAPP_TOKEN = "test-token";

const sent: any[][] = [];
vi.mock("whatsapp-api-js", () => ({
  WhatsAppAPI: class {
    sendMessage(...args: any[]) {
      sent.push(args);
      return Promise.resolve({ messages: [{ id: "wamid.TEST" }] });
    }
  },
}));

const { sendWhatsAppChoices } = await import("../../modules/communications/service");

const PHONE = "201022282802";

function lastMessage() {
  return sent[sent.length - 1][2];
}

describe("sendWhatsAppChoices", () => {
  it("uses reply buttons for up to three options, with Meta-safe titles", async () => {
    await sendWhatsAppChoices(PHONE, "أي مورد تقصد؟", [
      { label: "مورد أ", payload: "aiopt:q1:0" },
      // 24 chars is legal in a LIST row but NOT in a button title (max 20).
      { label: "الشركة العربية للتوريدات", payload: "aiopt:q1:1" },
    ]);

    const msg = lastMessage();
    expect(msg.type).toBe("button");
    expect(msg.body.text).toContain("أي مورد تقصد؟");
    expect(msg.action.buttons).toHaveLength(2);
    expect(msg.action.buttons[0].reply.id).toBe("aiopt:q1:0");
    expect(msg.action.buttons[1].reply.id).toBe("aiopt:q1:1");
    for (const b of msg.action.buttons) {
      expect(b.reply.title.length).toBeLessThanOrEqual(20);
    }
  });

  it("switches to a list message beyond three options", async () => {
    await sendWhatsAppChoices(
      PHONE,
      "أي أمر شراء؟",
      ["أ", "ب", "ج", "د"].map((label, i) => ({ label, payload: `aiopt:q2:${i}` })),
    );

    const msg = lastMessage();
    expect(msg.type).toBe("list");
    expect(msg.action.sections[0].rows).toHaveLength(4);
    expect(msg.action.sections[0].rows[3].id).toBe("aiopt:q2:3");
  });

  it("refuses to send a choice with no options", async () => {
    await expect(sendWhatsAppChoices(PHONE, "سؤال", [])).rejects.toThrow();
  });
});
