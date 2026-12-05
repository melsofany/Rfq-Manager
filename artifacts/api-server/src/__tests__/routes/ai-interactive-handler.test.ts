/**
 * The WhatsApp gateway's half of the tappable-answers feature.
 *
 * The tool tests prove the question is produced; these prove it is DELIVERED
 * and that a tap comes back as the operator's next message. The failure this
 * guards against is the silent one: a button is sent, the tap arrives, and
 * nothing resolves it — the operator sees a dead control and the agent never
 * hears the answer.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

process.env.DATABASE_URL = process.env.DATABASE_URL || "postgres://user:pass@localhost:5432/test";

const m = vi.hoisted(() => ({
  createPendingQuestion: vi.fn(),
  resolvePendingQuestion: vi.fn(),
  runAgent: vi.fn(),
  findAuthorizedUser: vi.fn(),
  loadSettings: vi.fn(),
  sendWhatsAppText: vi.fn(),
  sendWhatsAppDocument: vi.fn(),
  sendWhatsAppChoices: vi.fn(),
  downloadInboundMedia: vi.fn(),
}));

vi.mock("../../modules/ai-assistant/config", () => ({
  isAiConfigured: true,
  findAuthorizedUser: (...a: unknown[]) => m.findAuthorizedUser(...a),
  loadSettings: (...a: unknown[]) => m.loadSettings(...a),
}));

vi.mock("../../modules/ai-assistant/agent", () => ({
  runAgent: (...a: unknown[]) => m.runAgent(...a),
  resetHistory: vi.fn(),
}));

vi.mock("../../modules/communications/service", () => ({
  downloadInboundMedia: (...a: unknown[]) => m.downloadInboundMedia(...a),
  sendWhatsAppText: (...a: unknown[]) => m.sendWhatsAppText(...a),
  sendWhatsAppDocument: (...a: unknown[]) => m.sendWhatsAppDocument(...a),
  sendWhatsAppChoices: (...a: unknown[]) => m.sendWhatsAppChoices(...a),
}));

// Persistence is mocked; the PURE helpers stay real so the payload format under
// test is the one that actually ships.
vi.mock("../../modules/ai-assistant/agent-ui", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../modules/ai-assistant/agent-ui")>();
  return {
    ...actual,
    createPendingQuestion: (...a: unknown[]) => m.createPendingQuestion(...a),
    resolvePendingQuestion: (...a: unknown[]) => m.resolvePendingQuestion(...a),
  };
});

const { handleAiAssistantMessage, pendingAiAssistantWork } =
  await import("../../modules/ai-assistant/handler");

const PHONE = "201000000000";
const user = { id: 1, phone: PHONE, name: "مدير", employeeId: 7, role: "admin" };

const settings = {
  enabled: true,
  model: "m",
  baseUrl: null,
  systemPrompt: null,
  language: "ar",
  readOnlyMode: false,
};

const question = {
  id: "q1",
  body: "أي مورد تقصد؟",
  options: [{ label: "مورد أ" }, { label: "مورد ب" }],
};

beforeEach(() => {
  vi.clearAllMocks();
  m.findAuthorizedUser.mockResolvedValue(user);
  m.loadSettings.mockResolvedValue({ ...settings });
  m.runAgent.mockResolvedValue({ reply: "جواب", attachments: [] });
  m.createPendingQuestion.mockResolvedValue(undefined);
  m.sendWhatsAppText.mockResolvedValue("wamid");
  m.sendWhatsAppChoices.mockResolvedValue("wamid");
});

describe("delivering a question", () => {
  it("sends tappable choices instead of the text reply", async () => {
    m.runAgent.mockResolvedValue({ reply: "", attachments: [], ui: [question] });

    await handleAiAssistantMessage(PHONE, { type: "text", text: { body: "أي مورد؟" } });
    await pendingAiAssistantWork();

    // Stored BEFORE sending: a button whose answer cannot be resolved is a dead
    // control, so the row must exist first.
    expect(m.createPendingQuestion).toHaveBeenCalledWith(PHONE, question);
    const [, body, options] = m.sendWhatsAppChoices.mock.calls[0];
    expect(body).toBe("أي مورد تقصد؟");
    expect(options).toEqual([
      { label: "مورد أ", payload: "aiopt:q1:0" },
      { label: "مورد ب", payload: "aiopt:q1:1" },
    ]);
    // The question IS the reply; sending the empty text too would be noise.
    expect(m.sendWhatsAppText).not.toHaveBeenCalled();
  });

  it("falls back to numbered text in read-only mode", async () => {
    // The trial switch means nothing interactive leaves the process.
    m.loadSettings.mockResolvedValue({ ...settings, readOnlyMode: true });
    m.runAgent.mockResolvedValue({ reply: "", attachments: [], ui: [question] });

    await handleAiAssistantMessage(PHONE, { type: "text", text: { body: "أي مورد؟" } });
    await pendingAiAssistantWork();

    expect(m.sendWhatsAppChoices).not.toHaveBeenCalled();
    const [, text] = m.sendWhatsAppText.mock.calls[0];
    expect(text).toContain("أي مورد تقصد؟");
    expect(text).toContain("1. مورد أ");
  });

  it("degrades to text when the question cannot be stored", async () => {
    m.createPendingQuestion.mockRejectedValue(new Error("db down"));
    m.runAgent.mockResolvedValue({ reply: "", attachments: [], ui: [question] });

    await handleAiAssistantMessage(PHONE, { type: "text", text: { body: "أي مورد؟" } });
    await pendingAiAssistantWork();

    expect(m.sendWhatsAppChoices).not.toHaveBeenCalled();
    const [, text] = m.sendWhatsAppText.mock.calls[0];
    expect(text).toContain("1. مورد أ");
  });
});

describe("answering a question", () => {
  it("turns a tap into the operator's next message", async () => {
    m.resolvePendingQuestion.mockResolvedValue({ status: "ok", question });

    await handleAiAssistantMessage(PHONE, {
      type: "interactive",
      interactive: { button_reply: { id: "aiopt:q1:1" } },
    });
    await pendingAiAssistantWork();

    expect(m.resolvePendingQuestion).toHaveBeenCalledWith(PHONE, "q1");
    expect(m.runAgent).toHaveBeenCalledWith({ phone: PHONE, text: "اخترت: مورد ب" });
  });

  it("stays silent on a redelivered tap instead of running the agent twice", async () => {
    m.resolvePendingQuestion.mockResolvedValue({ status: "used" });

    await handleAiAssistantMessage(PHONE, {
      type: "interactive",
      interactive: { list_reply: { id: "aiopt:q1:0" } },
    });
    await pendingAiAssistantWork();

    expect(m.runAgent).not.toHaveBeenCalled();
    expect(m.sendWhatsAppText).not.toHaveBeenCalled();
  });

  it("tells the operator when the choice has expired", async () => {
    m.resolvePendingQuestion.mockResolvedValue({ status: "expired" });

    await handleAiAssistantMessage(PHONE, {
      type: "interactive",
      interactive: { button_reply: { id: "aiopt:q1:0" } },
    });
    await pendingAiAssistantWork();

    expect(m.runAgent).not.toHaveBeenCalled();
    expect(m.sendWhatsAppText.mock.calls[0][1]).toContain("انتهت صلاحية");
  });

  it("leaves an interactive payload from another flow alone", async () => {
    // A rep-bot or supplier button must not be read as an assistant answer.
    await handleAiAssistantMessage(PHONE, {
      type: "interactive",
      interactive: { button_reply: { id: "rep_po:receipt:4" } },
    });
    await pendingAiAssistantWork();

    expect(m.resolvePendingQuestion).not.toHaveBeenCalled();
    expect(m.runAgent).toHaveBeenCalledWith({
      phone: PHONE,
      text: "اكتب سؤالك نصيًا وسأجيبك فورًا.",
    });
  });
});
