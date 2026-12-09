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
  loadOpenTopics: vi.fn(),
  createTopic: vi.fn(),
  closeAllTopics: vi.fn(),
}));

// Task lanes are persistence; the ROUTING itself is pure and covered by
// `shared/ai-lanes.test.ts`. Here the lane only has to exist and reach the agent.
vi.mock("../../modules/ai-assistant/topics", () => ({
  loadOpenTopics: (...a: unknown[]) => m.loadOpenTopics(...a),
  createTopic: (...a: unknown[]) => m.createTopic(...a),
  closeAllTopics: (...a: unknown[]) => m.closeAllTopics(...a),
  loadTopicState: vi.fn(async () => null),
  saveTopicState: vi.fn(async () => {}),
  touchTopic: vi.fn(async () => {}),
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
  interactiveChoices: true,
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
  m.loadOpenTopics.mockResolvedValue([]);
  m.createTopic.mockResolvedValue(undefined);
  m.closeAllTopics.mockResolvedValue(undefined);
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

  it("still sends tappable choices in read-only mode", async () => {
    // The regression this locks: `readOnlyMode` is the trial assurance that the
    // assistant CHANGES nothing. A tappable question changes nothing, so the
    // trial must not downgrade it — that conflation is why the operator never
    // saw a button.
    m.loadSettings.mockResolvedValue({ ...settings, readOnlyMode: true });
    m.runAgent.mockResolvedValue({ reply: "", attachments: [], ui: [question] });

    await handleAiAssistantMessage(PHONE, { type: "text", text: { body: "أي مورد؟" } });
    await pendingAiAssistantWork();

    expect(m.sendWhatsAppChoices).toHaveBeenCalled();
  });

  it("falls back to numbered text when interactive choices are switched off", async () => {
    m.loadSettings.mockResolvedValue({ ...settings, interactiveChoices: false });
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

describe("delivering suggested next steps", () => {
  const suggestion = {
    id: "s1",
    body: "الخطوة التالية",
    options: [{ label: "اعمل PDF" }, { label: "قارن بالفترة السابقة" }],
    kind: "suggest" as const,
  };

  it("sends the answer first, then the chips under it", async () => {
    // The regression this locks: a suggestion is not a question, so the prose
    // must NOT be dropped — chips alone would throw the answer away.
    m.runAgent.mockResolvedValue({
      reply: "عدد الموردين 42.",
      attachments: [],
      ui: [suggestion],
    });

    await handleAiAssistantMessage(PHONE, { type: "text", text: { body: "كم عدد الموردين؟" } });
    await pendingAiAssistantWork();

    expect(m.sendWhatsAppText).toHaveBeenCalledWith(PHONE, "عدد الموردين 42.");
    expect(m.createPendingQuestion).toHaveBeenCalledWith(PHONE, suggestion);
    const [, body, options] = m.sendWhatsAppChoices.mock.calls[0];
    expect(body).toBe("الخطوة التالية");
    expect(options.map((o: { label: string }) => o.label)).toEqual([
      "اعمل PDF",
      "قارن بالفترة السابقة",
    ]);
    expect(m.sendWhatsAppText.mock.invocationCallOrder[0]).toBeLessThan(
      m.sendWhatsAppChoices.mock.invocationCallOrder[0],
    );
  });

  it("never sends an empty body when the answer is missing but chips exist", async () => {
    // The engine should not end a turn on a suggestion without an answer, but if
    // it ever does, an empty WhatsApp message is not a thing: the operator would
    // see chips and nothing else.
    m.runAgent.mockResolvedValue({ reply: "   ", attachments: [], ui: [suggestion] });

    await handleAiAssistantMessage(PHONE, { type: "text", text: { body: "كم عدد الموردين؟" } });
    await pendingAiAssistantWork();

    expect(m.sendWhatsAppText).not.toHaveBeenCalled();
    expect(m.sendWhatsAppChoices).toHaveBeenCalled();
  });

  it("reads a tapped suggestion as the next request, not as an answer", async () => {
    m.resolvePendingQuestion.mockResolvedValue({
      status: "ok",
      question: { ...suggestion, expiresAt: new Date(Date.now() + 60_000) },
    });

    await handleAiAssistantMessage(PHONE, {
      type: "interactive",
      interactive: { button_reply: { id: "aiopt:s1:0" } },
    });
    await pendingAiAssistantWork();

    // «اخترت: X» would tell the model it answered a question nobody asked.
    expect(m.runAgent).toHaveBeenCalledWith({
      phone: PHONE,
      text: "اعمل PDF",
      topicId: expect.any(String),
    });
  });
});

describe("task lanes", () => {
  it("opens a lane for a new task and hands it to the agent", async () => {
    await handleAiAssistantMessage(PHONE, { type: "text", text: { body: "كم عدد الموردين؟" } });
    await pendingAiAssistantWork();

    expect(m.loadOpenTopics).toHaveBeenCalledWith(PHONE);
    expect(m.createTopic).toHaveBeenCalledWith(
      PHONE,
      expect.objectContaining({ title: "كم عدد الموردين؟" }),
    );
    const payload = m.runAgent.mock.calls[0][0];
    expect(typeof payload.topicId).toBe("string");
    expect(payload.topicId.length).toBeGreaterThan(0);
  });

  it("keeps a follow-up in the lane that is already open", async () => {
    m.loadOpenTopics.mockResolvedValue([
      {
        topicId: "lane-pump",
        title: "آخر سعر بند المضخة",
        lastActivityAt: Date.now(),
        lastPartNo: "PUMP-12",
      },
    ]);

    await handleAiAssistantMessage(PHONE, { type: "text", text: { body: "وطب آخر سعر له؟" } });
    await pendingAiAssistantWork();

    expect(m.createTopic).not.toHaveBeenCalled();
    expect(m.runAgent.mock.calls[0][0].topicId).toBe("lane-pump");
  });

  it("closes the open lanes on a reset", async () => {
    await handleAiAssistantMessage(PHONE, { type: "text", text: { body: "/reset" } });
    await pendingAiAssistantWork();

    expect(m.closeAllTopics).toHaveBeenCalledWith(PHONE);
    expect(m.runAgent).not.toHaveBeenCalled();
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
    // The tap is the operator's next message; the turn is also routed to a task
    // lane, which is what `topicId` carries.
    expect(m.runAgent).toHaveBeenCalledWith({
      phone: PHONE,
      text: "اخترت: مورد ب",
      topicId: expect.any(String),
    });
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
      topicId: expect.any(String),
    });
  });
});
