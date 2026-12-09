/**
 * The prompt's STRUCTURE is a contract, not decoration.
 *
 * The rewrite follows the open-source agent prompts that hold up under long,
 * tool-heavy runs (Manus' `<agent_loop>`/`<message_rules>`, same.new's tag
 * sections, Cline's direct-tone rule): a tagged section per concern. The tags
 * are load-bearing — they are how a small model keeps the loop contract distinct
 * from the business facts instead of blurring them together.
 *
 * Two behaviours this guards were learned live:
 *  - the assistant used to narrate its tool calls to the operator ("سأستخدم أداة
 *    كذا", "search_database") instead of answering;
 *  - the prompt drifted away from naming the tools/parameters, which produced
 *    wrong-tool selection and repeated calls (PR #200), so the concrete names
 *    must stay even though the assistant must not SAY them.
 */
import { describe, it, expect } from "vitest";
import { systemPrompt } from "../../modules/ai-assistant/agent";
import { DEFAULT_SETTINGS, type AiSettings } from "../../modules/ai-assistant/config";

const settings: AiSettings = { ...DEFAULT_SETTINGS, language: "ar" };
const prompt = systemPrompt(settings);

describe("agent prompt structure (Manus/same.new style)", () => {
  it("keeps one tagged section per concern", () => {
    for (const tag of [
      "agent_loop",
      "action_rules",
      "reasoning",
      "communication_rules",
      "source_selection",
      "counting_rules",
      "knowledge_base",
      "capabilities",
      "security",
    ]) {
      expect(prompt, `missing <${tag}>`).toContain(`<${tag}>`);
      expect(prompt, `unclosed <${tag}>`).toContain(`</${tag}>`);
    }
  });

  it("states the loop contract: one tool per iteration, then stop", () => {
    expect(prompt).toContain("أداة واحدة في كل تكرار");
    expect(prompt).toContain("توقّف عن الأدوات واكتب الرد النهائي");
    // Repeating the same call with the same arguments is the recorded way this
    // assistant burns its per-model daily quota without making progress.
    expect(prompt).toContain("نفس المعطيات");
  });

  it("forbids narrating tool calls to the operator", () => {
    // The rule is about what the OPERATOR sees — the prompt itself still has to
    // name the tools (see the drift test below).
    expect(prompt).toContain("لا تذكر أسماء الأدوات للمدير");
  });

  it("requires ordered, numbered replies when the answer has several parts", () => {
    // The operator asked for replies that read as a structured answer, not a
    // wall of prose: numbered for steps/order, bullets for facts, a blank line
    // between sections. The old rule said the opposite ("no lists unless
    // needed"), which is what produced the long paragraphs.
    expect(prompt).toContain("قائمة مرقّمة");
    expect(prompt).toContain("القصير سطر أو سطران");
    expect(prompt).toContain("ولا فقرة طويلة");
  });

  it("distinguishes customer pricing from a supplier quote", () => {
    // Live: «كام طلب اتسعر» was answered with the count of requests that have a
    // SUPPLIER offer, which is a different number (11 vs 7 on last week's data).
    // The prompt must name the column that means "we gave the customer a price".
    expect(prompt).toContain("«اتسعر للعميل» ≠ «عرض مورد»");
    expect(prompt).toContain("customer_rfq_items.unit_price > 0");
    // And it must forbid narrating a fetch plan instead of answering.
    expect(prompt).toContain("ممنوع سرد خطة جلب");
  });

  it("requires the reasoning to follow from the evidence", () => {
    // Random / illogical answers are a REASONING failure, not a data one: the
    // model filled a gap with a plausible sentence. The check is stated before
    // the answer is written, and the consistency rules are what make it
    // verifiable rather than aspirational.
    expect(prompt).toContain("كل استنتاج يتبع من نتيجة أداة");
    expect(prompt).toContain("المجموع يساوي صفوفه");
    expect(prompt).toContain("فقل ما ينقصك بدل إجابة معقولة الشكل");
  });

  it("still names the concrete tools and parameters (PR #200 regression)", () => {
    // Removing these was the PR #200 defect: the model no longer knew which
    // parameter to pass, so it selected the wrong tool or looped.
    for (const token of [
      "scan_emails",
      "scan_email_items",
      "search_sent_emails",
      "lookup_document",
      "supplier_overview",
      "get_email_attachment",
      "start_census_job",
      "generate_pdf",
      "compareTable",
      "exportCsv",
      "contains",
    ]) {
      expect(prompt, `prompt stopped naming ${token}`).toContain(token);
    }
  });

  it("carries the current date so relative windows resolve", () => {
    expect(prompt).toMatch(/التاريخ اليوم: \d{4}-\d{2}-\d{2}/);
  });

  it("makes asking the operator the preferred move over guessing", () => {
    expect(prompt).toContain("اسأل المدير بوضوح بدل التخمين");
  });

  it("requires relaying the scan report and forbids a false 100%", () => {
    // The operator's tenth requirement: completeness is a claim about the run,
    // not about the request. The model must relay `reportText` and may only say
    // "100%"/"اكتمل" when the tool's own `complete` is true.
    expect(prompt).toContain("reportText");
    expect(prompt).toContain("complete=true");
  });
});
describe("the failure-recovery sections", () => {
  it("states that a tool error is not the end of the task", () => {
    // Added on the operator's report that the agent «فاشل وبيخبط»: a failed
    // tool call used to end the run. Manus' `<error_handling>` says otherwise.
    expect(prompt).toContain("<error_handling>");
    expect(prompt).toContain("</error_handling>");
    expect(prompt).toContain("خطأ الأداة ليس نهاية المهمة");
    expect(prompt).toContain("صنّف الخطأ");
  });

  it("requires a self-check before the final answer", () => {
    // Devin's rule: verify the work before reporting completion.
    expect(prompt).toContain("<verify_before_answer>");
    expect(prompt).toContain("</verify_before_answer>");
    expect(prompt).toContain("أجبت ما سُئل بالضبط");
    expect(prompt).toContain("لا كتابة ولا إرسال");
  });
});

describe("act-first and context-free messages", () => {
  it("tells the agent to execute with the default source instead of asking", () => {
    // The operator's own report: «اعمل تقرير PDF بأعلى 5 موردين» was answered
    // with «البيانات دي هجيبها من فين؟». Asking instead of executing is the
    // defect, so the default source and a stated assumption replace the question.
    expect(prompt).toContain("<act_first>");
    expect(prompt).toContain("نفّذ ولا تسأل");
    expect(prompt).toContain("قاعدة البيانات الداخلية");
  });

  it("forbids answering a question nobody asked", () => {
    // «؟؟» was answered with a paragraph about the company logo — a confident
    // answer to a question that was never put.
    expect(prompt).toContain("ممنوع الإجابة عن سؤال لم يُطرح");
    expect(prompt).toContain("رسالة بلا سياق");
  });

  it("names the ask_user capability and bounds when it may be used", () => {
    // The buttons are useless if the prompt never names the tool, and harmful
    // if it invites a menu on every reply. Both halves are asserted.
    expect(prompt).toContain("ask_user");
    expect(prompt).toContain("الالتباس الحقيقي فقط");
    expect(prompt).toContain("لا في كل رسالة");
  });
});

describe("the assistant never speaks about its own instructions", () => {
  const prompt = systemPrompt(settings);

  it("does not tell the model its knowledge is presented above its instructions", () => {
    // The operator was told «... المذكورة في تعليماتي» — a phrase the model took
    // from the prompt, which described its knowledge layers as being presented
    // ABOVE its instructions.
    expect(prompt).not.toContain("تُعرَض أعلى هذه التعليمات");
    expect(prompt).toContain("ثلاث طبقات معرفة متاحة لك");
  });

  it("forbids naming its instructions or knowledge sources to the operator", () => {
    expect(prompt).toContain("ولا تعليماتك ولا مصادر معرفتك");
  });

  it("says a question about HOW is not an ambiguity", () => {
    // The reported turn: after «مورد محدد» it asked whether he wanted a list or a
    // search instead of listing the suppliers.
    expect(prompt).toContain("سؤال عن الطريقة ليس التباسًا");
  });
});
