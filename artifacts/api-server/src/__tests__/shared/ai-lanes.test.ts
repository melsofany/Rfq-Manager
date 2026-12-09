/**
 * Routing a message to the right task, and telling the model which tasks exist.
 *
 * This is the guard for the failure the operator reports as «السياق بيدخل في
 * بعضه»: two tasks in one WhatsApp thread, and the answer to the second one
 * quoting the first one's part, supplier or figure. The routing decision is
 * deterministic, so it is asserted directly here rather than through a mocked
 * model — a model cannot be relied on to notice that it was handed the wrong
 * lane.
 */
import { describe, it, expect } from "vitest";
import {
  anchorsIn,
  laneAnchorSummary,
  laneTitle,
  looksLikeFollowUp,
  renderOpenLanesBlock,
  resolveLane,
  type LaneView,
} from "../../modules/ai-assistant/lanes";

const HOUR = 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 9, 12, 0, 0);

function lane(over: Partial<LaneView> & { topicId: string }): LaneView {
  return {
    title: "مهمة",
    lastActivityAt: NOW,
    ...over,
  };
}

/** A price question about one part from one supplier. */
const pumpLane = lane({
  topicId: "lane-pump",
  title: "آخر سعر بند المضخة",
  lastActivityAt: NOW - 2 * HOUR,
  lastPartNo: "PUMP-12",
  lastSupplier: "EDC",
  lastDocumentNumber: "P26E11407",
  lastPeriod: "2026",
});

/** A mail census running in the background of the same thread. */
const censusLane = lane({
  topicId: "lane-census",
  title: "حصر أوامر الشراء من الميل",
  lastActivityAt: NOW - 1 * HOUR,
  lastSupplier: "EDC",
  lastPeriod: "2025",
});

describe("anchorsIn", () => {
  it("finds a document-shaped token", () => {
    expect(anchorsIn("ابعتلي تفاصيل P26E11407")).toContain("p26e11407");
  });

  it("finds a bare long number", () => {
    expect(anchorsIn("ايه اللي في 22730؟")).toContain("22730");
  });

  it("finds nothing in a plain follow-up", () => {
    expect(anchorsIn("وطب آخر سعر له؟")).toEqual([]);
  });
});

describe("looksLikeFollowUp", () => {
  it("treats a short pronoun question as a follow-up", () => {
    expect(looksLikeFollowUp("وطب آخر سعر له؟")).toBe(true);
  });

  it("accepts the shadda and the plain spelling of the same word", () => {
    expect(looksLikeFollowUp("كمّل")).toBe(true);
    expect(looksLikeFollowUp("كمل")).toBe(true);
  });

  it("does not treat a message that names a document as a follow-up", () => {
    // «وده أمر الشراء P26E11407؟» names its own subject; it belongs to that
    // document's lane even though it also says «وده».
    expect(looksLikeFollowUp("وده أمر الشراء P26E11407؟")).toBe(false);
  });

  it("does not treat a long message as a follow-up", () => {
    const long =
      "كمان عايز أعرف كل أوامر الشراء اللي فيها بند المضخة من مورد EDC خلال سنة 2025 كاملة مع الأسعار";
    expect(looksLikeFollowUp(long)).toBe(false);
  });
});

describe("resolveLane", () => {
  it("opens a lane when nothing is open", () => {
    expect(resolveLane("كم عدد الموردين؟", [])).toEqual({
      kind: "new",
      reason: "لا توجد مهمة مفتوحة",
    });
  });

  it("routes a document number to the lane that recorded it, not the newest one", () => {
    // The census lane is NEWER, so recency alone would steal this question —
    // exactly the bleed. The document number is what decides.
    const decision = resolveLane("ابعتلي تفاصيل أمر الشراء P26E11407", [pumpLane, censusLane]);
    expect(decision.kind).toBe("continue");
    expect(decision.topicId).toBe("lane-pump");
  });

  it("routes a follow-up that names nothing to the active lane", () => {
    const decision = resolveLane("وطب آخر سعر له؟", [pumpLane, censusLane]);
    expect(decision.kind).toBe("continue");
    expect(decision.topicId).toBe("lane-census");
    expect(decision.reason).toContain("متابعة");
  });

  it("opens a NEW lane for a request that belongs to neither task", () => {
    // The word «2026» appears in the pump lane's period, and «أوامر الشراء» in
    // the census lane's title — neither may be enough to capture this question.
    const decision = resolveLane("اعمل تقرير عن أوامر الشراء في 2026", [pumpLane, censusLane]);
    expect(decision.kind).toBe("new");
  });

  it("routes by a named part number", () => {
    const decision = resolveLane("هات سعر PUMP-12 النهاردة", [pumpLane, censusLane]);
    expect(decision.kind).toBe("continue");
    expect(decision.topicId).toBe("lane-pump");
  });

  it("routes by a named supplier when that is all it has", () => {
    const supplierOnly = lane({
      topicId: "lane-supplier",
      title: "عروض مورد النور",
      lastSupplier: "شركة النور",
    });
    const decision = resolveLane("اعمل عرض سعر جديد لشركة النور", [censusLane, supplierOnly]);
    expect(decision.kind).toBe("continue");
    expect(decision.topicId).toBe("lane-supplier");
  });

  it("routes by the words of the task title", () => {
    const decision = resolveLane("مقارنة عروض الموردين", [
      pumpLane,
      lane({ topicId: "lane-compare", title: "مقارنة عروض الموردين" }),
    ]);
    expect(decision.kind).toBe("continue");
    expect(decision.topicId).toBe("lane-compare");
  });

  it("prefers the most recent lane when two lanes match equally", () => {
    const older = lane({
      topicId: "a",
      title: "حصر البريد من الميل",
      lastActivityAt: NOW - 5 * HOUR,
    });
    const newer = lane({
      topicId: "b",
      title: "حصر البريد من الميل",
      lastActivityAt: NOW - HOUR,
    });
    const decision = resolveLane("حصر البريد من الميل", [older, newer]);
    expect(decision.kind).toBe("continue");
    expect(decision.topicId).toBe("b");
  });

  it("needs more than one shared word to claim a message", () => {
    // One shared word is a coincidence («حصر» appears in half the operator's
    // questions); claiming the message on that alone would put a NEW task inside
    // an old lane, which is the bleed again.
    const decision = resolveLane("حصر", [pumpLane, censusLane]);
    expect(decision.kind).toBe("new");
  });
});

describe("laneTitle", () => {
  it("keeps a short question as it was written", () => {
    expect(laneTitle("آخر سعر بند المضخة")).toBe("آخر سعر بند المضخة");
  });

  it("collapses whitespace", () => {
    expect(laneTitle("آخر   سعر\nبند")).toBe("آخر سعر بند");
  });

  it("truncates a long message on a word boundary", () => {
    const title = laneTitle(
      "عايز أعرف كل أوامر الشراء الخاصة بمورد EDC خلال سنة 2026 مع الأسعار والكميات وكل التفاصيل",
    );
    expect(title.length).toBeLessThanOrEqual(61);
    expect(title.endsWith("…")).toBe(true);
    expect(title).not.toContain("  ");
  });

  it("falls back to a generic title for an empty message", () => {
    expect(laneTitle("   ")).toBe("مهمة");
  });
});

describe("renderOpenLanesBlock", () => {
  it("adds NOTHING when only one task is open", () => {
    // A conversation doing one thing must read exactly as it did before lanes
    // existed: no extra instructions, no extra tokens.
    expect(renderOpenLanesBlock([pumpLane], "lane-pump")).toBe("");
    expect(renderOpenLanesBlock([], undefined)).toBe("");
  });

  it("lists every open task and marks the current one", () => {
    const block = renderOpenLanesBlock([pumpLane, censusLane], "lane-pump");
    expect(block).toContain("آخر سعر بند المضخة");
    expect(block).toContain("حصر أوامر الشراء من الميل");
    expect(block).toContain("← المهمة الحالية");
    // The prohibition is the point of the block, so it is asserted, not assumed.
    expect(block).toContain("ممنوع أن تأخذ رقمًا أو جهة أو فترة من مهمة أخرى");
    expect(block).toContain("ask_user");
  });

  it("marks only the current task", () => {
    const block = renderOpenLanesBlock([pumpLane, censusLane], "lane-census");
    expect(block.split("← المهمة الحالية")).toHaveLength(2);
    expect(block).toContain("حصر أوامر الشراء من الميل (مورد EDC) ← المهمة الحالية");
  });
});

describe("laneAnchorSummary", () => {
  it("summarises the entities that identify the task", () => {
    expect(laneAnchorSummary(pumpLane)).toBe("مستند P26E11407 · بند PUMP-12 · مورد EDC");
  });

  it("is empty when nothing is recorded yet", () => {
    expect(laneAnchorSummary(lane({ topicId: "x", title: "t" }))).toBe("");
  });
});

/**
 * The misroute that answered from the wrong task, and the follow-ups that opened
 * an empty lane.
 *
 * Live report: "the replies are different from the question". Two causes, both
 * reproduced here against the real router:
 *   1. a message that NAMES a lane's own entity was sent to the ACTIVE lane,
 *      because the follow-up check ran before the entity score;
 *   2. «كام؟» and friends, the most common follow-ups in this product, were not in
 *      the fixed word list, so they opened a NEW lane whose history is empty.
 */
describe("lanes: which task a message belongs to", () => {
  it("sends a message that names an older lane's supplier to THAT lane", () => {
    const decision = resolveLane("EDC ورّد إيه الشهر ده؟", [
      lane({
        topicId: "pump",
        title: "أسعار المضخة",
        lastActivityAt: NOW - 60_000,
        lastSupplier: "EDC",
      }),
      lane({ topicId: "census", title: "حصر بنود الميل", lastActivityAt: NOW }),
    ]);
    // The follow-up word «ده» must not outrank the entity the message names.
    expect(decision).toMatchObject({ kind: "continue", topicId: "pump" });
  });

  it("sends a message that repeats an older lane's title words to that lane", () => {
    const decision = resolveLane("أسعار الموردين الشهر ده؟", [
      lane({ topicId: "prices", title: "أسعار الموردين الشهرية", lastActivityAt: NOW - 60_000 }),
      lane({ topicId: "census", title: "حصر بنود الميل", lastActivityAt: NOW }),
    ]);
    expect(decision).toMatchObject({ kind: "continue", topicId: "prices" });
  });

  it("still lets a document number win over everything", () => {
    const decision = resolveLane("P26E11407 اتبعت؟", [
      lane({
        topicId: "po",
        title: "أمر شراء",
        lastActivityAt: NOW - 60_000,
        lastDocumentNumber: "P26E11407",
      }),
      lane({ topicId: "census", title: "حصر بنود الميل", lastActivityAt: NOW }),
    ]);
    expect(decision).toMatchObject({ kind: "continue", topicId: "po" });
  });

  it("keeps a short follow-up with no identity in the active lane", () => {
    for (const text of ["كام؟", "امتى؟", "ليه؟", "ازاي؟", "وباقي البنود؟", "وبعد كده؟"]) {
      const decision = resolveLane(text, [
        lane({ topicId: "active", title: "حصر بنود الميل", lastActivityAt: NOW }),
      ]);
      expect(decision, text).toMatchObject({ kind: "continue", topicId: "active" });
    }
  });

  it("does not treat a short question that names a new subject as a follow-up", () => {
    // Starts with «كام» but names something: a new task, not a continuation.
    expect(looksLikeFollowUp("كام بند في ميل EDC؟")).toBe(false);
    expect(looksLikeFollowUp("كام بند في 2026؟")).toBe(false);
  });

  it("leaves a long message that merely contains a follow-up word alone", () => {
    const long =
      "عايز أعرف كمان كل البنود اللي اتسعرت للعميل في الربع الأخير مع أسماء الموردين وأرقام أوامر الشراء بتاعتهم";
    expect(looksLikeFollowUp(long)).toBe(false);
  });
});

/**
 * The reported WhatsApp turn, end to end at the router.
 *
 * «ايه اخر امر شراء صادر لمورد» opened a lane and the assistant asked «هل تقصد
 * موردًا محددًا أم كل الموردين؟». The operator answered «كل الموردين» — and that
 * answer opened a SECOND lane, so the model never saw the question it was
 * answering and produced a supplier ranking instead of the last purchase order.
 */
describe("lanes: the reported turn", () => {
  const opened = (title: string): LaneView =>
    lane({ topicId: "lane-1", title, lastActivityAt: NOW });

  it("keeps the answer to a clarifying question in the lane that asked it", () => {
    const decision = resolveLane("كل الموردين", [opened("ايه اخر امر شراء صادر لمورد")]);
    expect(decision).toMatchObject({ kind: "continue", topicId: "lane-1" });
  });

  it("keeps a TAPPED answer in the same lane", () => {
    // A tap arrives as «اخترت: <label>», which used to read as a new task too.
    const decision = resolveLane("اخترت: كل الموردين", [opened("ايه اخر امر شراء صادر لمورد")]);
    expect(decision).toMatchObject({ kind: "continue", topicId: "lane-1" });
  });

  it("keeps a short request for a file in the same lane", () => {
    const decision = resolveLane("اعمل PDF", [opened("ايه اخر امر شراء صادر لمورد")]);
    expect(decision).toMatchObject({ kind: "continue", topicId: "lane-1" });
  });

  it("still opens a lane for a new task stated in a full sentence", () => {
    const decision = resolveLane("ايه اخر امر شراء صادر لمورد", [opened("حصر بنود الميل")]);
    expect(decision.kind).toBe("new");
  });

  it("does not claim a one-word task name", () => {
    expect(resolveLane("حصر", [opened("حصر بنود الميل")]).kind).toBe("new");
  });
});
