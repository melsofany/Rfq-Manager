/**
 * AI Assistant — WhatsApp gateway.
 *
 * Handles inbound WhatsApp messages for allowlisted admin/manager numbers. The
 * assistant is tried BEFORE the representative bot / normal chat so an
 * allowlisted number's text reaches the agent. When WhatsApp media is enabled,
 * images/voice notes/documents are downloaded and handed to the model.
 */
import { logger } from "../../shared/logger";
import {
  downloadInboundMedia,
  sendWhatsAppText,
  sendWhatsAppDocument,
  sendWhatsAppChoices,
} from "../communications/service";
import { findAuthorizedUser, loadSettings, isAiConfigured, type AiSettings } from "./config";
import { runAgent } from "./agent";
import {
  buildOptionPayload,
  createPendingQuestion,
  parseOptionPayload,
  renderOptionsAsText,
  resolvePendingQuestion,
  type UiRequest,
} from "./agent-ui";
import { isQuotaError, isTimeoutError } from "./llm";
import { capInput, checkRateLimit, noteInjection } from "./guardrails";

/** Minimal structural view of an inbound Meta message (matches routes.ts). */
export interface WaInboundMessage {
  type: string;
  text?: { body?: string };
  image?: { id?: string; caption?: string; mime_type?: string };
  document?: { id?: string; filename?: string; mime_type?: string };
  audio?: { id?: string; mime_type?: string };
  video?: { id?: string; caption?: string; mime_type?: string };
  interactive?: { button_reply?: { id?: string }; list_reply?: { id?: string } };
  button?: { payload?: string };
}

const RESET_WORDS = ["/reset", "تصفير", "ازالة السياق", "إزالة السياق", "ابدأ من جديد"];

/**
 * How long an answer may take before we reassure the operator. Sending an ack
 * on every message would double the message traffic and read as noise, so it is
 * sent only when the answer is actually slow.
 */
const ACK_AFTER_MS = 6_000;

/**
 * Background answers currently in flight. Tracked so the work can be drained on
 * shutdown (and in tests) instead of being silently cut off mid-answer.
 */
const inFlight = new Set<Promise<void>>();

/** Resolves when every background answer has finished. */
export async function pendingAiAssistantWork(): Promise<void> {
  while (inFlight.size > 0) {
    await Promise.allSettled([...inFlight]);
  }
}

/**
 * Returns true when the AI assistant owns this message (i.e. the sender is an
 * allowlisted admin/manager). Returns false for everyone else so the normal
 * rep-bot / supplier chat flow continues untouched.
 *
 * The agent run itself happens in the BACKGROUND. A tool-calling answer takes
 * several provider round-trips (measured 10-40s), but Meta retries a webhook
 * that has not been acknowledged in a few seconds — so awaiting the answer here
 * made Meta redeliver the same message, running the whole thing twice and
 * burning double quota. Ownership is decided up front and the webhook returns
 * immediately; the reply is delivered when it is ready.
 */
export async function handleAiAssistantMessage(
  phone: string,
  msg: WaInboundMessage,
): Promise<boolean> {
  const user = await findAuthorizedUser(phone);
  if (!user) return false;

  // Admission control BEFORE any quota is spent. A flooded number is told to
  // wait rather than being answered until the day's quota is gone — the recorded
  // way this assistant goes silent for everyone.
  const rate = checkRateLimit(user.phone);
  if (!rate.allowed) {
    const waitSec = Math.ceil(rate.retryAfterMs / 1000);
    logger.warn({ phone: user.phone }, "AI assistant: rate limit exceeded");
    void sendWhatsAppText(
      user.phone,
      `وصلت للحد الأقصى من الرسائل في وقت قصير. حاول مرة أخرى بعد ${waitSec} ثانية.`,
    ).catch(() => {
      /* the notice must never break anything */
    });
    return true;
  }

  noteInjection(msg.text?.body ?? msg.image?.caption ?? "", user.phone);

  const ackTimer = setTimeout(() => {
    void sendWhatsAppText(user.phone, "⏳ جاري البحث في النظام... لحظات وأرسل لك الإجابة.").catch(
      () => {
        /* an ack must never break the answer */
      },
    );
  }, ACK_AFTER_MS);

  const work = respondToAuthorizedUser(user.phone, msg)
    .catch((err) => logger.error({ err, phone }, "AI assistant: background handling failed"))
    .finally(() => {
      clearTimeout(ackTimer);
      inFlight.delete(work);
    });
  inFlight.add(work);
  return true;
}

/** Does the actual work for an allowlisted sender; runs in the background. */
async function respondToAuthorizedUser(phone: string, msg: WaInboundMessage): Promise<void> {
  /**
   * The lane this message was routed to.
   *
   * Declared OUTSIDE the try so the failure path can still scope its job note to
   * this task: a census started in another lane is not "your job" here, and
   * saying so on a quota failure would send the operator to the wrong task.
   */
  let laneTopicId: string | undefined;
  if (!isAiConfigured) {
    await sendWhatsAppText(
      phone,
      "المساعد الذكي غير مُفعّل بعد: مفتاح الذكاء الاصطناعي (AI_API_KEY) غير مضبوط على الخادم.",
    );
    return;
  }

  const settings = await loadSettings();
  if (!settings.enabled) {
    await sendWhatsAppText(phone, "المساعد الذكي معطّل حاليًا من الإعدادات.");
    return;
  }

  try {
    const raw = msg.text?.body?.trim() || msg.image?.caption?.trim() || "";
    const { text: capped, truncated } = capInput(raw);
    if (truncated) {
      // Tell the operator rather than answering a silently-shortened question.
      await sendWhatsAppText(
        phone,
        "رسالتك طويلة جدًا فتم اختصارها. أرسل السؤال الأهم في البداية لو أمكن.",
      );
    }
    const text = capped;
    if (RESET_WORDS.includes(text.toLowerCase())) {
      const { resetHistory } = await import("./agent");
      await resetHistory(phone);
      // Also drop the "what are we talking about" context, or a stale part /
      // supplier from before the reset would still resolve pronouns in the new
      // conversation.
      const { clearConversationState } = await import("./conversation");
      await clearConversationState(phone);
      // Every lane's gate, not just the phone's: gates are keyed per lane.
      const { clearSourceChoicesFor } = await import("./source-choice");
      clearSourceChoicesFor(phone);
      // And drop the TASK LANES: a reset means «ابدأ من جديد», so a lane from
      // before the reset must not receive the next question or hand it an entity
      // the operator just cleared.
      const { closeAllTopics } = await import("./topics");
      await closeAllTopics(phone);
      // And drop the CACHED CENSUS. A reset means "start over with no prior
      // result": leaving the scan cache (or its Postgres mirror) in place would
      // let the next question reuse a cursor and a row set produced before the
      // reset — exactly the "don't rely on any previous result or sample" the
      // operator asked for, violated invisibly.
      const { clearScanCache, clearPersistedScanSessions } = await import("./email");
      clearScanCache();
      await clearPersistedScanSessions();
      await sendWhatsAppText(
        phone,
        "تم تصفير المحادثة والنتائج المحفوظة. اسألني عن أي شيء من جديد.",
      );
      return;
    }

    const payload: Parameters<typeof runAgent>[0] = { phone };

    // A tap on a question the assistant asked: the chosen option IS the
    // operator's next message. Resolved BEFORE the media branches so a tap is
    // never mistaken for an unsupported message type.
    const tapped = tappedOption(msg);
    if (tapped) {
      const resolution = await resolvePendingQuestion(phone, tapped.questionId);
      // A redelivered tap (Meta retries a webhook it could not ack) must not run
      // the agent a second time. Silence is the correct response.
      if (resolution.status === "used") return;
      if (resolution.status !== "ok" || !resolution.question) {
        await sendWhatsAppText(
          phone,
          resolution.status === "expired"
            ? "انتهت صلاحية هذا الاختيار. اكتب طلبك من جديد وسأسألك مرة أخرى إن لزم."
            : "لم أعد أجد السؤال المرتبط بهذا الاختيار. اكتب طلبك من جديد.",
        );
        return;
      }
      const option = resolution.question.options[tapped.index];
      if (!option) {
        await sendWhatsAppText(phone, "هذا الخيار لم يعد موجودًا. اكتب طلبك من جديد.");
        return;
      }
      // Stated as a choice so the transcript reads correctly: the question is
      // already the previous assistant turn, so «اخترت: X» answers it.
      //
      // A tap on a SUGGESTION is not an answer — nothing was asked. It is the
      // operator's next request, so it goes in as the request itself; prefixing
      // it with «اخترت:» would leave the model reading a choice nobody offered.
      payload.text =
        resolution.question.kind === "suggest" ? option.label : `اخترت: ${option.label}`;
    } else if (msg.type === "text") {
      payload.text = text;
    } else if (msg.type === "image" || msg.type === "sticker") {
      if (msg.image?.id) {
        const media = await downloadInboundMedia(msg.image.id);
        if (media) {
          payload.imageUrl = `data:${media.mimeType};base64,${media.buffer.toString("base64")}`;
        }
      }
      payload.text = text || "حلّل هذه الصورة.";
    } else if (msg.type === "audio") {
      if (msg.audio?.id) {
        const media = await downloadInboundMedia(msg.audio.id);
        if (media) payload.audio = { buffer: media.buffer, mimeType: media.mimeType };
      }
    } else if (msg.type === "document") {
      const doc = msg.document;
      if (doc?.id) {
        const media = await downloadInboundMedia(doc.id);
        if (media) {
          payload.document = {
            buffer: media.buffer,
            mimeType: doc.mime_type || media.mimeType,
            filename: doc.filename,
          };
        }
      }
      // A caption ("لخّص ده") is the question about the file; without one, ask
      // the model to work out what the file is and answer about it.
      payload.text = text || "اقرأ هذا الملف ولخّص لي أهم ما فيه.";
    } else if (msg.type === "interactive" || msg.type === "button" || msg.type === "video") {
      // Videos are not read: too large to download and not a document format the
      // model can interpret usefully here. Text captions are still answered.
      payload.text = text || "اكتب سؤالك نصيًا وسأجيبك فورًا.";
    } else {
      return;
    }

    // Which TASK this message belongs to. Resolved before the run because the
    // lane decides which history and which entities the model is given: with two
    // tasks in play, the other task's turns must not be in the prompt at all.
    payload.topicId = await laneForTurn(phone, text || payload.text || "");
    laneTopicId = payload.topicId;

    const result = await runAgent(payload);
    // A question replaces the text reply: the question IS the answer, and the
    // model's prose would only repeat it. `readOnlyMode` is carried in so the
    // trial switch degrades to plain text instead of interactive payloads.
    //
    // A SUGGESTION is the opposite: the answer already stands, and the chips
    // only offer what to do next — so the text goes FIRST and the chips ride
    // after it. Sending the chips alone would throw the answer away.
    const ui = result.ui ?? [];
    const questions = ui.filter((request) => request.kind !== "suggest");
    const suggestions = ui.filter((request) => request.kind === "suggest");
    if (questions.length > 0) {
      for (const question of questions) {
        await deliverQuestion(phone, question, settings);
      }
    } else {
      // Never send an empty body: with chips underneath it the operator would see
      // a suggestion and no answer, and WhatsApp rejects the empty message anyway.
      const answer = (result.reply ?? "").trim();
      if (answer) await sendWhatsAppText(phone, answer);
    }
    for (const suggestion of suggestions) {
      await deliverQuestion(phone, suggestion, settings);
    }

    for (const att of result.attachments) {
      try {
        await sendWhatsAppDocument(phone, att.buffer, att.filename, att.mimeType);
      } catch (err) {
        logger.warn({ err, phone }, "AI assistant: sending generated file failed");
      }
    }
  } catch (err) {
    logger.error({ err, phone }, "AI assistant: handling failed");
    const quota = isQuotaError(err);
    const timedOut = isTimeoutError(err);
    let message = quota
      ? `المساعد الذكي وصل لحد الاستخدام المسموح من المزود حاليًا (حصة الموديلات المجانية). ${quotaResetHint()} جرّب سؤالًا أكثر تحديدًا (مثل رقم أمر التوريد) — كل سؤال يستهلك عدة طلبات من نفس الحصة.`
      : timedOut
        ? "استغرق الطلب وقتًا أطول من المسموح فتم إيقافه. جرّب سؤالًا أكثر تحديدًا (مثل رقم أمر التوريد) وسأجيب أسرع."
        : "تعذّر معالجة طلبك حاليًا. حاول مرة أخرى بعد قليل.";
    if (quota) {
      // A quota failure is NOT always a dead end: a census already handed to a
      // background job keeps running (it reads mail locally and spends no model
      // quota), so its report will still arrive. Saying only «quota exhausted»
      // would make the operator re-send a request whose answer is already on the
      // way — and each re-send is another wasted model call.
      const active = await activeJobNote(phone, laneTopicId).catch(() => "");
      if (active) message = `${message}\n${active}`;
    }
    try {
      await sendWhatsAppText(phone, message);
    } catch {
      /* ignore */
    }
  }
}

/**
 * Which task lane this message belongs to, creating one when it starts a new task.
 *
 * Returns undefined when lane routing itself fails: the turn then runs on the
 * legacy single history, which is exactly what shipped before lanes existed. A
 * bookkeeping failure must never cost the operator an answer.
 */
async function laneForTurn(phone: string, text: string): Promise<string | undefined> {
  try {
    const { loadOpenTopics, createTopic } = await import("./topics");
    const { resolveLane, laneTitle, newTopicId } = await import("./lanes");
    const lanes = await loadOpenTopics(phone);
    const decision = resolveLane(text, lanes);
    if (decision.kind === "continue" && decision.topicId) {
      logger.info(
        { phone, topicId: decision.topicId, reason: decision.reason },
        "AI assistant: message routed to an open task lane",
      );
      return decision.topicId;
    }
    const topicId = newTopicId();
    await createTopic(phone, { topicId, title: laneTitle(text) });
    logger.info({ phone, topicId, reason: decision.reason }, "AI assistant: new task lane opened");
    return topicId;
  } catch (err) {
    logger.warn({ err, phone }, "AI assistant: lane routing failed — using the single history");
    return undefined;
  }
}

/** The payload of a tapped interactive element, if it is one of ours. */
function tappedOption(msg: WaInboundMessage): { questionId: string; index: number } | null {
  const payload =
    msg.interactive?.button_reply?.id ?? msg.interactive?.list_reply?.id ?? msg.button?.payload;
  return parseOptionPayload(payload);
}

/**
 * Delivers a question with tappable answers.
 *
 * The question is stored BEFORE it is sent: a button whose answer cannot be
 * resolved is worse than no button. A storage failure — or the `interactiveChoices`
 * switch being off — falls back to plain text with the options numbered, which
 * the operator can always answer by typing.
 *
 * This is gated on `interactiveChoices`, NOT on `readOnlyMode`: the trial
 * assurance means «the assistant changes nothing», and a tappable question
 * changes nothing. Conflating the two silently turned every question into plain
 * text for the whole trial.
 */
async function deliverQuestion(
  phone: string,
  request: UiRequest,
  settings: AiSettings,
): Promise<void> {
  if (settings.interactiveChoices) {
    try {
      await createPendingQuestion(phone, request);
      const options = request.options.map((option, index) => ({
        ...option,
        payload: buildOptionPayload(request.id, index),
      }));
      await sendWhatsAppChoices(phone, request.body, options);
      return;
    } catch (err) {
      logger.warn({ err, phone }, "AI assistant: sending tappable choices failed — using text");
    }
  }
  await sendWhatsAppText(phone, renderOptionsAsText(request));
}

/**
 * The Gemini free tier resets at midnight PACIFIC. Saying «حاول بعد قليل» invites
 * the operator to retry during a window that CANNOT recover — a message that
 * cannot be acted on. This is advisory only; if Google changes the reset the
 * worst case is a stale hint, never a wrong action.
 */
function quotaResetHint(): string {
  try {
    const now = new Date();
    const pacific = new Date(now.toLocaleString("en-US", { timeZone: "America/Los_Angeles" }));
    const midnight = new Date(pacific);
    midnight.setHours(24, 0, 0, 0);
    const minutes = Math.max(1, Math.round((midnight.getTime() - pacific.getTime()) / 60_000));
    const h = Math.floor(minutes / 60);
    const m = minutes % 60;
    const human = h > 0 ? `${h} ساعة${m ? ` و${m} دقيقة` : ""}` : `${m} دقيقة`;
    return `تتجدد الحصة حوالي منتصف الليل بتوقيت الباسيفيك (بعد نحو ${human}). اضبط DEEPSEEK_API_KEY كمزوّد احتياطي لتجنّب التوقف.`;
  } catch {
    return "حاول مرة أخرى بعد قليل.";
  }
}

/**
 * A line telling the operator that a background job is still working (and will
 * report on its own), or "" when there is nothing in flight. Kept here rather
 * than in the prompt so it is stated even when the model never got a turn.
 */
async function activeJobNote(phone: string, topicId?: string): Promise<string> {
  const { listJobs } = await import("./jobs");
  const jobs = await listJobs(phone, 5, topicId);
  const active = jobs.find((j) => j.status === "queued" || j.status === "running");
  if (!active) return "";
  return (
    `لكن مهمة الحصر #${active.id} لا تزال تعمل في الخلفية وتقرأ البريد مباشرة ` +
    `(بدون استهلاك حصة الموديل)، وسيصلك تقريرها على واتساب عند الانتهاء.`
  );
}
