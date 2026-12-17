/**
 * AI Assistant — OpenAI-compatible chat client with function/tool calling.
 *
 * Works with any OpenAI-compatible endpoint (OpenAI, Azure-compatible gateways,
 * OpenRouter, local vLLM/Ollama) by pointing AI_BASE_URL at it. Supports both
 * plain text turns and image turns (vision) via the multimodal content array.
 */
import { logger } from "../../shared/logger";
import {
  AI_API_KEY,
  DEFAULT_BASE_URL,
  DEFAULT_MODEL,
  GEMINI_BASE_URL,
  GEMINI_MEDIA_MODEL,
  TRANSCRIBE_EXTRA_MODELS,
  DEEPSEEK_API_KEY,
  DEEPSEEK_BASE_URL,
  DEEPSEEK_FALLBACK_MODELS,
  DEEPSEEK_MODEL,
  FALLBACK_MODELS,
  isDailyQuotaExhausted,
  isDeepSeekEndpoint,
  isGeminiEndpoint,
  isGeminiModelId,
  isProviderUnavailable,
} from "./config";
import {
  delegateCompletion,
  delegateMode,
  delegateWaitMs,
  enqueueModelRequest,
  isDelegating,
} from "./delegated";

export type ChatRole = "system" | "user" | "assistant" | "tool";

/**
 * Cap on extracted document text handed to the model. Long enough for a full
 * supplier invoice or a couple of pages of a PO, short enough not to crowd out
 * the conversation or the tool results.
 *
 * Lives here rather than in `agent.ts` because the tool registry needs it too,
 * and `agent.ts` imports the registry — a shared home avoids the cycle.
 */
export const MAX_DOCUMENT_CHARS = 40_000;

export interface TextPart {
  type: "text";
  text: string;
}
export interface ImagePart {
  type: "image_url";
  image_url: { url: string };
}
export type ContentPart = TextPart | ImagePart;

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
  /**
   * Gemini 3 returns an opaque `extra_content.google.thought_signature` on the
   * assistant tool-call turn and REQUIRES it to be echoed back on the next
   * request, otherwise the API returns 400. We keep the raw object so it
   * round-trips untouched.
   */
  extra_content?: { google?: { thought_signature?: string } };
}

export interface ChatMessage {
  role: ChatRole;
  content: string | ContentPart[] | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  name?: string;
  /**
   * The reasoning variant returns the model's chain of thought on its assistant
   * turns. Captured so it can be echoed back on a tool-call turn (DeepSeek's
   * documented thinking-mode contract) — see `withReasoningEcho`.
   */
  reasoning_content?: string;
}

export interface ToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface ChatResult {
  content: string | null;
  toolCalls: ToolCall[];
  finishReason: string | null;
  /** The model that actually produced this result (not necessarily the primary). */
  modelUsed?: string;
  /** The provider that actually produced this result ("gemini" | "deepseek"). */
  providerUsed?: ModelProvider;
  /**
   * The model's reasoning, when the provider returns it (DeepSeek thinking
   * mode). Echoed back on the assistant tool-call turn — see `ChatMessage`.
   */
  reasoningContent?: string;
}

/** Provider identity, used for the per-model exhaustion memory and the logs. */
export type ModelProvider = "gemini" | "deepseek";

/** One model on one provider, with everything needed to call it. */
interface ModelCandidate {
  model: string;
  base: string;
  apiKey: string;
  provider: ModelProvider;
}

export class AiError extends Error {
  status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = "AiError";
    this.status = status;
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Ceiling on ONE provider attempt. A request that has not answered in this long
 * is better abandoned than waited on: the operator is watching a chat window.
 */
const ATTEMPT_TIMEOUT_MS = Number(process.env.AI_ATTEMPT_TIMEOUT_MS) || 45_000;

/**
 * Output-token ceilings. See `maxTokensFor` for why a reasoning model needs the
 * larger one: its thinking is charged against the same budget as its reply.
 */
const DEFAULT_MAX_TOKENS = Number(process.env.AI_MAX_TOKENS) || 1600;
const REASONING_MAX_TOKENS = Number(process.env.AI_REASONING_MAX_TOKENS) || 8000;

/**
 * Ceiling on ALL attempts for one completion, across every retry and fallback.
 *
 * Without this, the worst case was candidates × attempts × attempt-timeout — 7
 * models × 2 × 90s ≈ 21 minutes. The reply was still generated, just long after
 * the operator had given up and concluded they were being ignored. A budget
 * makes the failure mode a prompt error message instead of silence.
 *
 * Read per call (not a constant) so tests can shorten it.
 */
export function completionBudgetMs(): number {
  return Number(process.env.AI_COMPLETION_BUDGET_MS) || 100_000;
}

/**
 * The budget ONE completion may actually spend, capped by what the run has left.
 *
 * `completionBudgetMs` is a per-completion allowance, NOT a promise that the run
 * can fund it. The recorded live failure is exactly that mismatch: a tool spent
 * ~85s of a 150s run, the completion then asked for its full 100s, could not be
 * honoured, was aborted, and threw «LLM request budget of 100000ms exhausted
 * before an answer» — on every attempt — so `finalText` stayed null and the
 * operator got the exhausted notice AFTER the work had been done. Doing the work
 * guaranteed there was no time to speak.
 *
 * Returning the smaller of the two makes the budget honest: a completion that
 * cannot be funded fails fast and cheaply, and the caller answers from what it
 * already has, instead of burning the remainder of the run on an attempt that was
 * never going to finish.
 */
export function completionBudgetFor(deadlineMs?: number, now: number = Date.now()): number {
  const budget = completionBudgetMs();
  if (typeof deadlineMs !== "number") return budget;
  const left = deadlineMs - now;
  if (!Number.isFinite(left)) return budget;
  return Math.max(1_000, Math.min(budget, left));
}

/** True when an error means "we ran out of time", not "the model refused". */
export function isTimeoutError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /abort|timed? ?out|budget/i.test(msg);
}

/**
 * True when a 400 means THIS model cannot handle the request's content rather
 * than the request being malformed.
 *
 * Measured live: `deepseek-chat` rejects an image part with 400 while the
 * reasoning model accepts it, and `tool_choice:"none"` is refused by some
 * models. A 400 is normally permanent (the same request fails on every model),
 * but a capability gap is the opposite — the next model may well serve it. The
 * distinction has to be made from the message, because the status is identical.
 */
function isCapabilityMismatch(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /unsupported image|image_url|tool_choice|does not support (images?|tools?|vision)/i.test(
    msg,
  );
}

/**
 * Output-token ceiling for a request.
 *
 * A REASONING model spends this same budget on its invisible `reasoning_content`
 * BEFORE any visible text. Measured live against `deepseek-v4-pro` with a real
 * 120-row tool result: at `max_tokens:1600` the model returned
 * `finish_reason:"length"` with `completion_tokens:1600` **all** attributed to
 * `reasoning_tokens` and `content: ""` — the answer was empty, so the engine
 * discarded a run that had done its work and the operator saw «نفدت محاولات
 * المعالجة قبل الوصول لرد نهائي». At 4000 the same request answered in 440
 * chars. The cap must therefore exceed the thinking, not just the reply.
 *
 * Non-reasoning ids keep the original ceiling: their budget is the whole reply,
 * and raising it would only make a runaway response slower to cut off.
 */
export function maxTokensFor(model: string): number {
  return /deepseek-(v\d|r\d|reasoner)/i.test(model) ? REASONING_MAX_TOKENS : DEFAULT_MAX_TOKENS;
}

/**
 * DeepSeek can occasionally emit its native DSML tool syntax in `message.content`
 * instead of filling OpenAI's `message.tool_calls` field. If that text reaches the
 * agent as prose, the operator sees fake `<DSML...invoke>` instructions and the
 * requested operation never runs. Convert only the strict DSML invoke/parameter
 * shape here; ordinary prose is left untouched.
 */
function parseDsmlToolCalls(content: string): ToolCall[] {
  const normalized = content
    .replace(/<\s*DSML\s*[｜|]{2}\s*/gi, "<DSML ")
    .replace(/<\/\s*DSML\s*[｜|]{2}\s*/gi, "</DSML ");
  const invokes =
    /<\s*DSML\s+invoke\b[^>]*\bname\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/\s*DSML\s+invoke\s*>/gi;
  const parameters =
    /<\s*DSML\s+parameter\b[^>]*\bname\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/\s*DSML\s+parameter\s*>/gi;
  const calls: ToolCall[] = [];
  for (const match of normalized.matchAll(invokes)) {
    const args: Record<string, unknown> = {};
    for (const parameter of match[2].matchAll(parameters)) {
      const raw = parameter[2].trim();
      let value: unknown = raw;
      if (/^(true|false)$/i.test(raw)) value = raw.toLowerCase() === "true";
      else if (/^-?\d+(?:\.\d+)?$/.test(raw)) value = Number(raw);
      else {
        try {
          value = JSON.parse(raw);
        } catch {
          // DSML strings are intentionally kept as strings when not JSON.
        }
      }
      args[parameter[1]] = value;
    }
    calls.push({
      id: `dsml_${calls.length + 1}`,
      type: "function",
      function: { name: match[1], arguments: JSON.stringify(args) },
    });
  }
  return calls;
}

/** Single attempt against one model. Throws AiError; 429/503 are retryable. */
async function requestCompletion(opts: {
  candidate: ModelCandidate;
  body: string;
  /** Combined with the per-attempt timeout; aborts when the caller's budget ends. */
  signal?: AbortSignal;
}): Promise<ChatResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ATTEMPT_TIMEOUT_MS);
  // `AbortSignal.any` (with a fallback) so an expired overall deadline cancels
  // the in-flight request instead of the attempt running to its own timeout.
  const onOuterAbort = () => controller.abort();
  if (opts.signal) {
    if (opts.signal.aborted) controller.abort();
    else opts.signal.addEventListener("abort", onOuterAbort, { once: true });
  }
  try {
    const res = await fetch(`${opts.candidate.base}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${opts.candidate.apiKey}`,
      },
      body: opts.body,
      signal: controller.signal,
    });
    const text = await res.text();
    if (!res.ok) {
      throw new AiError(`LLM request failed (${res.status}): ${text.slice(0, 300)}`, res.status);
    }
    const json = JSON.parse(text) as {
      choices?: Array<{
        message?: {
          content?: string | null;
          tool_calls?: ToolCall[];
          reasoning_content?: string | null;
        };
        finish_reason?: string;
      }>;
    };
    const choice = json.choices?.[0];
    const rawContent = choice?.message?.content ?? null;
    const dsmlCalls = rawContent ? parseDsmlToolCalls(rawContent) : [];
    const reasoning = choice?.message?.reasoning_content;
    return {
      // A DSML turn is an assistant tool-call turn, not prose. Dropping its raw
      // markup here prevents it from being echoed back to the provider or stored
      // as a user-visible answer; the engine receives the normalized calls below.
      content: dsmlCalls.length ? null : rawContent,
      toolCalls: choice?.message?.tool_calls?.length ? choice.message.tool_calls : dsmlCalls,
      finishReason: choice?.finish_reason ?? null,
      reasoningContent: typeof reasoning === "string" ? reasoning : undefined,
    };
  } catch (err) {
    if (err instanceof AiError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    throw new AiError(`LLM request error: ${msg}`);
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onOuterAbort);
  }
}

export async function chatCompletion(opts: {
  model: string;
  baseUrl?: string | null;
  messages: ChatMessage[];
  tools?: ToolDefinition[];
  temperature?: number;
  maxTokens?: number;
  /**
   * "auto" lets the model call tools; "none" forbids it. Passing "none" on the
   * final round is what stops a tool-happy model from looping until the budget
   * runs out and leaving no answer to send.
   */
  toolChoice?: "auto" | "none";
  /**
   * Caller's overall deadline. Combined with the per-completion budget so a
   * multi-round agent run cannot outlive the time the operator is willing to
   * wait, no matter how many rounds or models it goes through.
   */
  signal?: AbortSignal;
  /**
   * Wall-clock instant by which this completion must be DONE — the caller's run
   * deadline minus whatever it reserves for delivering the answer. Clamps the
   * per-completion allowance to what the run can actually fund, so a completion
   * that follows an expensive tool fails fast instead of spending the rest of the
   * run on an attempt that cannot finish (see `completionBudgetFor`).
   */
  deadlineMs?: number;
}): Promise<ChatResult> {
  // Delegated mode: the request goes to an external worker instead of a
  // provider, so this runs BEFORE the provider-key check — the worker needs no
  // key here. The wait is clamped by the same completion budget the provider
  // path honours, so a delegated hop can never outlive the run.
  // Shadow: record exactly what the worker would have been asked, then answer
  // through the provider as always. Nothing here can change the reply, and a
  // failed shadow enqueue must never surface to the operator.
  if (delegateMode() === "shadow") {
    void enqueueModelRequest({
      // A tool-capable completion is an assistant turn; anything else is a
      // single-shot text call (classification, second opinion).
      kind: opts.tools && opts.tools.length ? "chat" : "text",
      notify: false,
      model: opts.model,
      messages: opts.messages,
      tools: opts.tools,
      toolChoice: opts.toolChoice,
      waitMs: delegateWaitMs(),
    }).catch((err) => logger.warn({ err }, "delegated model: shadow enqueue failed"));
  }
  if (isDelegating()) {
    const answer = await delegateCompletion({
      model: opts.model,
      messages: opts.messages,
      tools: opts.tools,
      toolChoice: opts.toolChoice,
      waitMs: Math.max(1_000, Math.min(delegateWaitMs(), completionBudgetFor(opts.deadlineMs))),
    });
    if (answer) {
      return {
        content: answer.content,
        toolCalls: answer.toolCalls,
        finishReason: answer.toolCalls.length ? "tool_calls" : "stop",
        modelUsed: "instinct-delegated",
      };
    }
    throw new AiError("delegated model did not answer before the deadline");
  }
  if (!AI_API_KEY && !DEEPSEEK_API_KEY) {
    throw new AiError("AI_API_KEY / OPENAI_API_KEY not configured");
  }
  const primaryBase = (opts.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, "");
  const hasTools = Boolean(opts.tools && opts.tools.length);
  const toolChoice = opts.toolChoice ?? "auto";
  const buildBody = (model: string, provider: ModelProvider) =>
    JSON.stringify({
      model,
      messages: messagesForProvider(withReasoningEcho(opts.messages), provider),
      tools: hasTools ? opts.tools : undefined,
      tool_choice: hasTools ? toolChoice : undefined,
      temperature: opts.temperature ?? 0.2,
      max_tokens: opts.maxTokens ?? maxTokensFor(model),
    });

  // Transient provider errors worth retrying on the SAME model. Measured
  // against Gemini: a 503 is usually a brief "high demand" blip that clears in
  // under a second, but 500/502/504 tend to persist for the whole request and
  // retrying them only delays the fallback. Only 503 is retried.
  const RETRYABLE = new Set([503]);
  const MAX_ATTEMPTS = 2;
  // 429 or 404 on the model means this model is exhausted/unavailable: move on
  // rather than retrying it. Gemini's free tier caps a single model at 20
  // requests/day, so switching is the only way to stay usable.
  //
  // 402/401/403 are the PROVIDER refusing to serve at all — an unpaid balance, a
  // key without the API enabled. Retrying is pointless AND giving up is wrong:
  // the next provider in the chain is unaffected. Measured live: a DeepSeek key
  // with no balance answered 402 on every request, and because 402 was not in
  // this set the chain threw before Gemini (which worked) was ever dialled —
  // the assistant answered nothing at all.
  const SWITCH_MODEL = new Set([429, 404, 402, 401, 403]);
  /**
   * A 429 carrying `retryDelay` is a per-MINUTE limit, not the daily cap — the
   * model recovers in seconds and is usually the better model. Waiting it out
   * beats falling through to a weaker one, but only up to this bound: the
   * operator is waiting live, and a hint longer than this is better served by
   * switching models immediately.
   */
  const MAX_QUOTA_WAIT_MS = 5_000;
  const candidates = modelChain(opts.model, primaryBase);
  let lastError: AiError | null = null;

  // One deadline for the whole chain. Checked before each attempt so the chain
  // cannot start work it has no time to finish, and passed to the request so an
  // in-flight attempt is cancelled the moment the budget expires.
  const budgetMs = completionBudgetFor(opts.deadlineMs);
  const deadline = Date.now() + budgetMs;
  const budget = new AbortController();
  const budgetTimer = setTimeout(() => budget.abort(), budgetMs);
  // Also abort when the CALLER's deadline ends — that is the whole agent run's
  // budget, which is what the operator actually experiences.
  const onCallerAbort = () => budget.abort();
  if (opts.signal) {
    if (opts.signal.aborted) budget.abort();
    else opts.signal.addEventListener("abort", onCallerAbort, { once: true });
  }

  /**
   * Time ONE model may consume before the chain moves on.
   *
   * Without this, an overloaded model that answers 503 slowly (observed: ~40s
   * per attempt live) spent the entire completion budget on its own retries, so
   * the reliable fallbacks were never reached and the operator got a timeout
   * instead of an answer. Sharing the budget evenly is what guarantees every
   * candidate gets a turn.
   */
  const perModelMs = Math.max(5_000, Math.floor(budgetMs / Math.max(candidates.length, 1)));

  /**
   * Time reserved for the SECOND provider, out of reach of the primary's chain.
   *
   * `perModelMs` alone is not a guarantee: with 7 Gemini models in the chain, an
   * outage that makes EVERY one of them answer 503 spends 7 × perModelMs (≈78s of
   * the 100s budget) before DeepSeek is ever tried — and a slow 503 (measured
   * live at ~40s) exhausts the budget outright, so the healthy provider is never
   * reached. The reserve makes that impossible: the primary's models cannot run
   * the clock past `deadline - secondaryReserveMs`, so the alternative provider
   * always gets at least its own slice.
   *
   * The reserve only exists when a secondary provider is actually in the chain —
   * a single-provider deployment keeps the whole budget for its only provider.
   */
  const providersInChain = new Set(candidates.map((c) => c.provider)).size;
  const secondaryReserveMs =
    providersInChain > 1 ? Math.max(5_000, Math.floor(budgetMs * SECONDARY_RESERVE_SHARE)) : 0;
  const primaryDeadline = deadline - secondaryReserveMs;
  const deadlineFor = (provider: ModelProvider) =>
    provider === candidates[0]?.provider && secondaryReserveMs > 0 ? primaryDeadline : deadline;

  // Providers proven unusable DURING THIS CALL. A provider that refuses to serve
  // (no balance, key not enabled) refuses every one of its models identically,
  // so the remaining ones are skipped rather than each spending a request and a
  // slice of the budget to learn the same thing.
  const unavailableProviders = new Set<ModelProvider>();

  try {
    outer: for (const candidate of candidates) {
      const { model, provider } = candidate;
      if (unavailableProviders.has(provider)) continue outer;
      let waitedForQuota = false;
      const providerDeadline = deadlineFor(provider);
      const modelDeadline = Math.min(Date.now() + perModelMs, providerDeadline);
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        // Stop the moment EITHER budget is spent. Checking the caller's signal
        // too means an expired agent-run budget ends the chain here instead of
        // walking the remaining models with requests that are already aborted.
        // ...and when only the invisible reserve ends it, skip to the provider
        // that reserve exists for rather than failing the request.
        if (budget.signal.aborted || Date.now() >= providerDeadline) {
          if (providerDeadline < deadline) continue outer;
          throw new AiError(`LLM request budget of ${budgetMs}ms exhausted before an answer`);
        }
        try {
          const result = await requestCompletion({
            candidate,
            body: buildBody(model, provider),
            signal: budget.signal,
          });
          rememberWorkingModel(model, provider);
          return { ...result, modelUsed: model, providerUsed: provider };
        } catch (err) {
          if (!(err instanceof AiError)) throw err;
          lastError = err;
          const status = err.status;

          // A permanent error (bad request, auth) is the same on every model —
          // surface it immediately instead of burning the fallbacks. The one
          // exception is a capability gap: the model cannot read an image or
          // refuses the tool choice, which the NEXT model may handle.
          if (status != null && !SWITCH_MODEL.has(status) && !RETRYABLE.has(status)) {
            if (status === 400 && isCapabilityMismatch(err)) {
              logger.warn(
                { model, provider, status },
                "AI assistant: model cannot handle this content, trying next model",
              );
              continue outer;
            }
            throw err;
          }

          if (isProviderUnavailable(err)) {
            // The provider itself is out (balance/key), so every model it serves
            // fails identically: move straight to the next provider instead of
            // spending a per-model slice on each of its models.
            unavailableProviders.add(provider);
            logger.warn(
              { model, provider, status, reason: err.message.slice(0, 160) },
              "AI assistant: provider unavailable, moving to the next provider",
            );
            continue outer;
          }

          if (status != null && SWITCH_MODEL.has(status)) {
            // A 429 is two different things and the delay alone cannot tell them
            // apart: the per-MINUTE cap says «retry in 25.7s» and so does the
            // per-DAY cap (measured live — the daily one even reports a 25s
            // delay). Only the daily marker means "switch model"; anything else
            // is a short window the SAME model will serve after a wait, which
            // keeps the better model instead of demoting the conversation to a
            // weaker one for its remaining rounds.
            const delayMs = parseRetryDelayMs(err.message);
            const daily = isDailyQuotaExhausted(err);
            if (
              status === 429 &&
              !daily &&
              !waitedForQuota &&
              delayMs != null &&
              delayMs <= MAX_QUOTA_WAIT_MS &&
              Date.now() + delayMs < providerDeadline
            ) {
              waitedForQuota = true;
              logger.info(
                { model, delayMs },
                "AI assistant: rate limited for a short window, waiting instead of downgrading",
              );
              await sleep(delayMs + 400);
              attempt--; // the wait is not a failed attempt against this model
              continue;
            }
            // A daily cap is out until the provider's reset — remember it so the
            // remaining tool-calling rounds don't re-probe it. A short cap that
            // we could not wait out (no delay stated, or too long for the
            // remaining budget) is NOT remembered: the model is likely fine on
            // the next question, and a stale 1-hour blacklist would silence a
            // model that has recovered.
            if (daily) markModelExhausted(model);
            logger.warn(
              {
                model,
                provider,
                status,
                daily,
                retryAfter: delayMs != null ? delayMs / 1000 : undefined,
              },
              daily
                ? "AI assistant: model out for the day, trying next model"
                : "AI assistant: model unavailable, trying next model",
            );
            continue outer;
          }

          // Retryable (503 high demand): back off, retry the same model. Once its
          // attempts are spent, fall through to the next candidate rather than
          // failing — an overloaded model is exactly when a different model
          // succeeds.
          if (attempt < MAX_ATTEMPTS && Date.now() < modelDeadline) {
            if (Date.now() + 300 >= providerDeadline) {
              // This candidate has no time left. If it is only the reserved slice
              // that ended here, move on so the other provider still gets a turn.
              if (providerDeadline < deadline) continue outer;
              throw new AiError(`LLM request budget of ${budgetMs}ms exhausted before an answer`);
            }
            await sleep(300);
          }
        }
      }
      logger.warn(
        { model, provider, status: lastError?.status },
        "AI assistant: model exhausted, trying next",
      );
    }
    throw lastError ?? new AiError("LLM request failed");
  } finally {
    clearTimeout(budgetTimer);
    opts.signal?.removeEventListener("abort", onCallerAbort);
  }
}

/**
 * Which provider a model id belongs to.
 *
 * The endpoint decides in the normal case. The exception is an operator picking
 * a DeepSeek model in the settings while `AI_BASE_URL` still points at Gemini
 * (the default): the id must be routed to DeepSeek's own endpoint, or the
 * request would ask Gemini for a model it has never heard of and 404.
 */
function resolveProvider(model: string, base: string): ModelProvider {
  // The MODEL ID decides, because a Gemini id sent to DeepSeek (or the reverse)
  // 404s on every request. Order matters: an operator may set
  // `AI_MODEL=deepseek-v4-pro` while `AI_BASE_URL` still points at Gemini, and
  // that id must still reach DeepSeek.
  if (model === DEEPSEEK_MODEL || DEEPSEEK_FALLBACK_MODELS.includes(model)) return "deepseek";
  if (isGeminiModelId(model)) return "gemini";
  // An unrecognised id has no provider of its own, so the configured endpoint
  // decides; a null base means the default endpoint.
  const effective = base || DEFAULT_BASE_URL;
  return isDeepSeekEndpoint(effective) ? "deepseek" : "gemini";
}

/** Everything needed to call one provider: base URL, key and its own chain. */
function providerConfig(provider: ModelProvider, primaryBase: string) {
  if (provider === "deepseek") {
    return {
      base: DEEPSEEK_BASE_URL.replace(/\/+$/, ""),
      apiKey: DEEPSEEK_API_KEY,
      chain: [DEEPSEEK_MODEL, ...DEEPSEEK_FALLBACK_MODELS],
    };
  }
  // Gemini's endpoint is NOT `primaryBase` when DeepSeek is the primary: the
  // secondary chain would otherwise send Gemini model ids to DeepSeek's URL,
  // where they 404 (or, as measured here, the whole request is rejected) —
  // i.e. the cross-provider rescue would silently not exist. A Gemini primaryBase
  // is still honoured, so a custom gateway keeps working; a null one resolves to
  // the default endpoint (DeepSeek), hence to `GEMINI_BASE_URL` here.
  const effective = primaryBase || DEFAULT_BASE_URL;
  const base = isGeminiEndpoint(effective) ? effective : GEMINI_BASE_URL;
  return { base, apiKey: AI_API_KEY, chain: FALLBACK_MODELS };
}

/**
 * Models to try, in order, for one completion, across BOTH providers.
 *
 * Order of business:
 *  1. Whatever last succeeded for this process (a warm model is the cheapest
 *     and most likely to answer again).
 *  2. The requested model on its own endpoint.
 *  3. The rest of that provider's chain.
 *  4. The OTHER provider's chain — this is the point of the change: when
 *     Gemini's per-model daily quota is spent, its whole chain is out and only
 *     a different provider can answer.
 *
 * Known-exhausted models are skipped entirely. Each candidate carries its own
 * base URL and key, because the two providers differ in both.
 */
function modelChain(primary: string, primaryBase: string): ModelCandidate[] {
  let primaryProvider = resolveProvider(primary, primaryBase);
  // A provider with no key can only ever return 401 — a permanent error that
  // would short-circuit the chain. Use the other provider instead.
  const keyFor = (p: ModelProvider) => (p === "deepseek" ? DEEPSEEK_API_KEY : AI_API_KEY);
  if (!keyFor(primaryProvider)) {
    const other: ModelProvider = primaryProvider === "deepseek" ? "gemini" : "deepseek";
    if (keyFor(other)) {
      logger.warn(
        { model: primary, provider: primaryProvider },
        "AI assistant: primary provider has no key — using the configured provider",
      );
      primaryProvider = other;
    }
  }

  const cfg = providerConfig(primaryProvider, primaryBase);
  const primaryChain: ModelCandidate[] = [primary, ...cfg.chain.filter((m) => m !== primary)].map(
    (m) => ({ model: m, base: cfg.base, apiKey: cfg.apiKey, provider: primaryProvider }),
  );

  // The secondary provider is offered only when it is configured and is
  // genuinely a different provider — pointing AI_BASE_URL at DeepSeek must not
  // enqueue DeepSeek twice.
  const secondaryChain: ModelCandidate[] = [];
  const secondaryProvider: ModelProvider | null =
    primaryProvider === "deepseek" ? "gemini" : DEEPSEEK_API_KEY ? "deepseek" : null;
  if (secondaryProvider) {
    const sec = providerConfig(secondaryProvider, primaryBase);
    if (sec.apiKey) {
      for (const m of sec.chain) {
        secondaryChain.push({
          model: m,
          base: sec.base,
          apiKey: sec.apiKey,
          provider: secondaryProvider,
        });
      }
    }
  }

  const ordered = [...primaryChain, ...secondaryChain];

  // A warm model is promoted to the front.
  const preferred = lastWorkingModel();
  if (preferred) {
    const i = ordered.findIndex((c) => c.model === preferred);
    if (i > 0) ordered.unshift(ordered.splice(i, 1)[0]);
  }

  const usable = ordered.filter((c) => !isModelExhausted(c.model));
  // If every model is remembered as out, the memory is stale rather than the
  // world having ended — try them all again instead of failing instantly, so
  // the caller still surfaces the provider's own quota error.
  return usable.length > 0 ? usable : ordered;
}

/**
 * Google's documented placeholder for a tool call whose thought signature was
 * not captured (for example a turn that another provider produced). Gemini
 * accepts it in place of the real signature; without any signature it rejects
 * the request with 400 "missing a thought_signature".
 */
export const GEMINI_SIGNATURE_PLACEHOLDER = "skip_thought_signature_validator";

/**
 * Adapt a conversation's replayed tool-call turns to the provider about to
 * receive them.
 *
 * The fallback chain moves a run from one provider to the other mid-conversation.
 * A tool-call turn produced by DeepSeek carries no Gemini signature, so replaying
 * it to Gemini failed with 400 and the forced answer was lost (live,
 * 2026-10-08: "forced-answer turn failed" after a 85s census). For Gemini every
 * tool call gets a signature, keeping the real one when present. Other
 * providers receive the messages untouched.
 */
export function messagesForProvider(
  messages: ChatMessage[],
  provider: ModelProvider,
): ChatMessage[] {
  if (provider !== "gemini") return messages;
  let changed = false;
  const out = messages.map((m) => {
    if (m.role !== "assistant" || !m.tool_calls?.length) return m;
    let turnChanged = false;
    const calls = m.tool_calls.map((call) => {
      if (call.extra_content?.google?.thought_signature) return call;
      turnChanged = true;
      return {
        ...call,
        extra_content: {
          ...call.extra_content,
          google: { thought_signature: GEMINI_SIGNATURE_PLACEHOLDER },
        },
      };
    });
    if (!turnChanged) return m;
    changed = true;
    return { ...m, tool_calls: calls };
  });
  return changed ? out : messages;
}

/**
 * Populate `reasoning_content` on every assistant tool-call turn.
 *
 * DeepSeek's thinking mode documents that the reasoning must be passed back on
 * the following request; the turn may have come from Gemini (which returns no
 * such field) or from the non-reasoning DeepSeek model, so the echo cannot rely
 * on it having been captured. An empty string is accepted as the placeholder
 * (measured live 2026-09), which satisfies the contract without inventing
 * reasoning. Measured on this key the API also accepts the field being absent,
 * so this is compatibility rather than a workaround — but it is the documented
 * shape and costs nothing.
 *
 * Only tool-call turns are touched: a plain assistant text turn is accepted
 * either way, and adding a field there would be noise.
 */
export function withReasoningEcho(messages: ChatMessage[]): ChatMessage[] {
  let changed = false;
  const out = messages.map((m) => {
    if (m.role !== "assistant" || !m.tool_calls?.length) return m;
    if (typeof m.reasoning_content === "string") return m;
    changed = true;
    return { ...m, reasoning_content: "" };
  });
  return changed ? out : messages;
}

/** Model that most recently answered, reused for the next request. */
let cachedWorkingModel: string | null = null;
let cachedWorkingProvider: ModelProvider | null = null;

function lastWorkingModel(): string | null {
  return cachedWorkingModel;
}

function rememberWorkingModel(model: string, provider: ModelProvider): void {
  if (cachedWorkingModel !== model || cachedWorkingProvider !== provider) {
    cachedWorkingModel = model;
    cachedWorkingProvider = provider;
    logger.info({ model, provider }, "AI assistant: using model");
  }
}

/**
 * Day-level quota exhaustion, keyed by model. Gemini's free tier is per-model
 * and resets daily, so an exhausted model is skipped for an hour — long enough
 * to stop the repeated probes, short enough to pick it back up after a reset.
 */
const exhaustedUntil = new Map<string, number>();
/**
 * Fraction of one completion's budget held back for the SECOND provider.
 *
 * Not a tuning knob so much as a floor under the failover: without it, a primary
 * chain of 7 models can consume the entire budget (7 × perModelMs ≈ 78s of 100s)
 * before the alternative provider is tried, which is the failure the operator
 * reported — a quota message while a healthy provider sat unused. 40% leaves the
 * secondary roughly 40s, enough for a full tool-calling round on DeepSeek.
 */
const SECONDARY_RESERVE_SHARE = 0.4;

/** Test seam: inspect the reserved secondary share without a request. */
export function secondaryReserveShare(): number {
  return SECONDARY_RESERVE_SHARE;
}

const EXHAUSTED_TTL_MS = 60 * 60 * 1000;

function markModelExhausted(model: string): void {
  exhaustedUntil.set(model, Date.now() + EXHAUSTED_TTL_MS);
}

function isModelExhausted(model: string): boolean {
  const until = exhaustedUntil.get(model);
  if (until == null) return false;
  if (Date.now() >= until) {
    exhaustedUntil.delete(model);
    return false;
  }
  return true;
}

/** Test seam: clear the model-selection memory between cases. */
export function resetModelState(): void {
  cachedWorkingModel = null;
  cachedWorkingProvider = null;
  exhaustedUntil.clear();
}

/** Test seam: inspect the cross-provider candidate chain without a request. */
export function modelChainForTest(primary: string, primaryBase: string) {
  return modelChain(primary, primaryBase);
}

/**
 * Parse the wait a provider asks for before retrying.
 *
 * Gemini returns both a `retryDelay` field and a human phrase ("Please retry in
 * 11.2s") in the 429 body; accept either. Returns null when the provider said
 * nothing, which is the signal that the limit is not a short one.
 */
export function parseRetryDelayMs(message: string): number | null {
  const field = /"retryDelay"\s*:\s*"([\d.]+)s"/i.exec(message);
  const phrase = /retry in ([\d.]+)s/i.exec(message);
  const seconds = field?.[1] ?? phrase?.[1];
  if (seconds == null) return null;
  const n = Number(seconds);
  return Number.isFinite(n) ? Math.round(n * 1000) : null;
}

/** True when the error means "this provider/model is out of capacity or quota". */
export function isQuotaError(err: unknown): boolean {
  return err instanceof AiError && (err.status === 429 || err.status === 503);
}

/**
 * List model ids available on the configured OpenAI-compatible endpoint.
 * Used by the admin UI to offer valid choices instead of free text.
 */
export async function listModels(baseUrl?: string | null): Promise<string[]> {
  const base = (baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, "");
  // Each provider is queried with its OWN key: asking the Gemini endpoint with
  // the DeepSeek key (or vice versa) only yields an empty list.
  const key = isDeepSeekEndpoint(base) ? DEEPSEEK_API_KEY : AI_API_KEY;
  if (!key) return [];
  try {
    const res = await fetch(`${base}/models`, {
      headers: { Authorization: `Bearer ${key}` },
    });
    if (!res.ok) return [];
    const json = (await res.json()) as { data?: Array<{ id?: string }> };
    return (json.data ?? [])
      .map((m) => (m.id ?? "").replace(/^models\//, ""))
      .filter(Boolean)
      .sort();
  } catch (err) {
    logger.warn({ err }, "AI assistant: model listing failed");
    return [];
  }
}

/**
 * List the models the configured PRIMARY provider offers, followed by the
 * DeepSeek fallback's when it is configured. The admin UI shows one list so an
 * operator can pick a model from either provider; the provider is inferred from
 * the chosen id's chain when the request is made.
 */
export async function listAllModels(baseUrl?: string | null): Promise<string[]> {
  const primary = await listModels(baseUrl);
  const base = (baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, "");
  const extras: string[] = [];
  // The OTHER provider's models are offered too, because they are genuinely
  // selectable: the chain falls back across providers, and Gemini remains
  // configured for the media capabilities. Only the secondary is added — adding
  // the primary again would duplicate it.
  if (!isDeepSeekEndpoint(base) && DEEPSEEK_API_KEY) {
    extras.push(...(await listModels(DEEPSEEK_BASE_URL)));
  } else if (isDeepSeekEndpoint(base) && AI_API_KEY) {
    extras.push(...(await listModels(GEMINI_BASE_URL)));
  }
  return Array.from(new Set([...primary, ...extras])).sort();
}

/**
 * Transcribe an audio buffer (WhatsApp voice note). Returns null when
 * transcription is unavailable so the caller can degrade gracefully.
 *
 * Two backends:
 * - Gemini: the OpenAI-compatible surface has NO `/audio/transcriptions`
 *   endpoint (404) and its `input_audio` path only accepts wav/mp3 — WhatsApp
 *   sends ogg/opus. The native `generateContent` endpoint accepts any MIME type,
 *   so we post the raw bytes as `inline_data`. Gemini then answers the prompt
 *   with the transcript.
 * - OpenAI-compatible: `/audio/transcriptions` with whisper-1.
 */
export async function transcribeAudio(
  buffer: Buffer,
  mimeType: string,
  baseUrl?: string | null,
  model?: string | null,
): Promise<string | null> {
  if (!AI_API_KEY) return null;
  // Voice notes are read by GEMINI regardless of the configured CHAT provider:
  // DeepSeek has no transcription endpoint. The media endpoint is therefore taken
  // from `GEMINI_BASE_URL`, not from `baseUrl` (which now points at DeepSeek) —
  // deriving it from the chat base silently disabled every voice note when the
  // primary changed.
  const mediaBase = GEMINI_BASE_URL;
  if (isGeminiEndpoint(mediaBase)) {
    return extractWithGemini(
      buffer,
      mimeType,
      TRANSCRIBE_PROMPT,
      mediaBase,
      model,
      TRANSCRIBE_EXTRA_MODELS,
    );
  }
  // Only reached when the operator explicitly points the media endpoint at a
  // non-Gemini whisper-compatible gateway.
  if (isDeepSeekEndpoint(mediaBase)) return null;
  return transcribeWithWhisper(buffer, mimeType, mediaBase);
}

const TRANSCRIBE_PROMPT =
  "حوّل هذه الرسالة الصوتية إلى نص مكتوب كما هي، بنفس اللغة، دون أي إضافة أو تعليق. أعد النص فقط.";

/** What the model is asked to do with a document it cannot read as plain text. */
const DOCUMENT_PROMPT =
  "استخرج كل المعلومات المفيدة من هذا الملف: الأرقام، الأسماء، التواريخ، " +
  "البنود والكميات والأسعار، وأي جدول. اكتب النص المنظّم الذي يمكن الاعتماد " +
  "عليه كنصّ، بنفس اللغة، دون تعليق على الملف نفسه.";

/**
 * Read a document (PDF, image of a document, spreadsheet export) as text.
 *
 * Uses the same native `generateContent` + `inline_data` path as voice notes:
 * Gemini accepts PDF and image bytes directly, which avoids adding a PDF parser
 * (the Render image has no `pdftotext`) and handles scanned/photographed
 * documents that a text extractor cannot. Returns null when the endpoint is not
 * Gemini or the call fails — the caller then tells the operator it could not be
 * read rather than inventing an answer.
 */
export async function extractDocumentText(
  buffer: Buffer,
  mimeType: string,
  baseUrl?: string | null,
  model?: string | null,
  /**
   * Overrides the generic "describe this file" instruction. The supplier
   * review centre needs a STRUCTURED reply (JSON with named fields) rather
   * than prose, and re-implementing the Gemini inline_data call to get it
   * would duplicate the retry/fallback chain that lives here.
   */
  prompt?: string | null,
): Promise<string | null> {
  if (!AI_API_KEY) return null;
  // Documents are read by GEMINI for the same reason as voice notes: its native
  // `inline_data` path accepts PDF and image bytes directly, and DeepSeek's files
  // API rejects PDFs. The chat provider is irrelevant here, so the media endpoint
  // is fixed to Gemini rather than derived from `baseUrl`.
  if (!isGeminiEndpoint(GEMINI_BASE_URL)) return null;
  return extractWithGemini(buffer, mimeType, prompt || DOCUMENT_PROMPT, GEMINI_BASE_URL, model);
}

/** MIME types Gemini reads as inline document data. */
export function isReadableDocumentMime(mimeType: string): boolean {
  const t = (mimeType || "").toLowerCase();
  return (
    t === "application/pdf" ||
    t.startsWith("image/") ||
    t === "text/plain" ||
    t === "text/csv" ||
    // A document mislabelled by the sender still has to be readable: EDC marks
    // real PDFs `application/doc`, and mail clients hand over unknown binary
    // parts as `application/octet-stream`. Content sniffing happens downstream;
    // refusing these by MIME alone is what left the attachments unreadable.
    t === "application/doc" ||
    t === "application/msword" ||
    t === "application/octet-stream"
  );
}

async function extractWithGemini(
  buffer: Buffer,
  mimeType: string,
  prompt: string,
  baseUrl?: string | null,
  model?: string | null,
  extraCandidates: readonly string[] = [],
): Promise<string | null> {
  // The media chain is a GEMINI chain: the caller's `model` is the CHAT model,
  // which is DeepSeek in the default deployment and would 404 against
  // `generateContent`. `GEMINI_MEDIA_MODEL` heads the chain and the Gemini
  // fallbacks follow, so a retired media id degrades instead of failing.
  const mediaModel = isGeminiModelId(model) ? model : null;
  const candidates = [
    mediaModel || GEMINI_MEDIA_MODEL,
    ...FALLBACK_MODELS,
    ...extraCandidates,
  ].filter((m, i, arr) => Boolean(m) && arr.indexOf(m) === i);
  for (const candidate of candidates) {
    const text = await extractWithGeminiModel(buffer, mimeType, prompt, baseUrl, candidate);
    if (text) {
      logger.info({ model: candidate }, "AI assistant: Gemini media model answered");
      return text;
    }
  }
  return null;
}

/** Statuses Gemini returns when the model is busy or rate-limited; worth retrying. */
const TRANSIENT_GEMINI_STATUS = new Set([429, 500, 502, 503, 504]);

/**
 * Waits between attempts on the SAME model when Gemini is overloaded. Two retries
 * (1.5s, then 3s) ride out a short "high demand" spike before the next model in
 * the fallback chain is tried.
 */
export const GEMINI_RETRY_DELAYS_MS = [1500, 3000];

async function extractWithGeminiModel(
  buffer: Buffer,
  mimeType: string,
  prompt: string,
  baseUrl: string | null | undefined,
  model: string,
): Promise<string | null> {
  const base = (baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, "").replace(/\/openai$/, "");
  const url = `${base}/models/${encodeURIComponent(model)}:generateContent`;
  const body = JSON.stringify({
    contents: [
      {
        parts: [
          { text: prompt },
          {
            inline_data: {
              mime_type: mimeType || "application/octet-stream",
              data: buffer.toString("base64"),
            },
          },
        ],
      },
    ],
  });
  for (let attempt = 0; ; attempt++) {
    const retriesLeft = attempt < GEMINI_RETRY_DELAYS_MS.length;
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": AI_API_KEY,
        },
        body,
      });
      if (!res.ok) {
        if (TRANSIENT_GEMINI_STATUS.has(res.status) && retriesLeft) {
          logger.info(
            { status: res.status, model, attempt },
            "AI assistant: Gemini busy, retrying transcription",
          );
          await new Promise((r) => setTimeout(r, GEMINI_RETRY_DELAYS_MS[attempt]));
          continue;
        }
        logger.warn(
          { status: res.status, model, body: (await res.text()).slice(0, 300) },
          "AI assistant: Gemini transcription failed",
        );
        return null;
      }
      const json = (await res.json()) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      };
      const text = json.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("") ?? "";
      return text.trim() || null;
    } catch (err) {
      if (retriesLeft) {
        await new Promise((r) => setTimeout(r, GEMINI_RETRY_DELAYS_MS[attempt]));
        continue;
      }
      logger.warn({ err, model }, "AI assistant: Gemini transcription error");
      return null;
    }
  }
}

async function transcribeWithWhisper(
  buffer: Buffer,
  mimeType: string,
  baseUrl?: string | null,
): Promise<string | null> {
  const base = (baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, "");
  try {
    const ext = mimeType.includes("ogg") ? "ogg" : mimeType.includes("mp4") ? "mp4" : "m4a";
    const blob = new Blob([new Uint8Array(buffer)], { type: mimeType });
    const form = new FormData();
    form.append("file", blob, `audio.${ext}`);
    form.append("model", "whisper-1");
    const res = await fetch(`${base}/audio/transcriptions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${AI_API_KEY}` },
      body: form,
    });
    if (!res.ok) return null;
    const json = (await res.json()) as { text?: string };
    return json.text?.trim() || null;
  } catch (err) {
    logger.warn({ err }, "AI assistant: audio transcription failed");
    return null;
  }
}
