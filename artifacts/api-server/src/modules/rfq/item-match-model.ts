/**
 * Item identity by understanding — هوية البند بالفهم
 *
 * The deterministic path (part number, folded description, alias) is fast and
 * exact, but it cannot see that «كونتاكتو 32 أمبير شنايدر» and "contactor 32A
 * Schneider" are the same item. This module asks the model one narrow question
 * over a small candidate list the master already produced by keyword.
 *
 * The contract with the caller is deliberately one-sided:
 *  • a MATCH means attach the line to that existing item;
 *  • NO MATCH means the model looked and none of the candidates is the item;
 *  • `null` means the model could not answer — unavailable, too slow, or not
 *    parseable. The caller MUST treat null as "do not create", never as "no
 *    match", so a model outage can never manufacture a duplicate.
 */
import { chatCompletion } from "../ai-assistant/llm";
import { FAST_MODEL } from "../ai-assistant/config";
import { logger } from "../../shared/logger";

export interface MatchCandidate {
  id: number;
  code: string | null;
  partNo: string | null;
  description: string;
}

export interface ModelMatch {
  /** The candidate the line is, or null when it is none of them. */
  itemMasterId: number | null;
  /** False when the model itself was not sure — the caller sends those to review. */
  confident: boolean;
  reason: string;
}

const SYSTEM = `You decide whether a procurement line is an existing catalogue item.
You are given one NEW line (description and part number) and CANDIDATES from the item master.

The deciding evidence is the manufacturer's reference, not the wording.
- Two lines are the same item only when their references resolve to the same product: the same part number, or a catalogue number and a manufacturer reference that name the same thing.
- Brand, model, type and rating help you judge whether two references name the same product. Word overlap in the description does NOT: a cable family, a contactor family or a pipe fitting family all read almost identically while differing in size, coil voltage, thread or rating, and those differences are real.
- A description that matches but a reference that differs is NOT a match. Answer itemMasterId null with confident false, so a human decides.
- If one side has no usable reference at all, you cannot establish identity: answer itemMasterId null with confident false.
Arabic, English, abbreviations, transliterations and brand spellings do not matter when they name the same reference.

Reply with JSON only, no prose:
{"itemMasterId": <candidate id> | null, "confident": true|false, "reason": "<one short sentence naming the evidence>"}
Use itemMasterId null when the line is not demonstrably one of the candidates.`;

export async function matchItemWithModel(input: {
  description: string | null | undefined;
  partNo: string | null | undefined;
  candidates: MatchCandidate[];
  deadlineMs?: number;
}): Promise<ModelMatch | null> {
  const { description, partNo, candidates } = input;
  if (!candidates.length) return { itemMasterId: null, confident: true, reason: "no candidates" };
  const list = candidates
    .map((c) => `- id ${c.id} | code ${c.code ?? "—"} | p/n ${c.partNo ?? "—"} | ${c.description}`)
    .join("\n");
  const user = `NEW LINE\npart number: ${partNo ?? "—"}\ndescription: ${description ?? "—"}\n\nCANDIDATES\n${list}`;
  try {
    const res = await chatCompletion({
      model: FAST_MODEL,
      temperature: 0,
      maxTokens: 200,
      messages: [
        { role: "system", content: SYSTEM },
        { role: "user", content: user },
      ],
      deadlineMs: input.deadlineMs,
    });
    const text = String((res as { content?: string }).content ?? "").trim();
    const json = text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1);
    const parsed = JSON.parse(json) as {
      itemMasterId?: number | null;
      confident?: boolean;
      reason?: string;
    };
    const id = typeof parsed.itemMasterId === "number" ? parsed.itemMasterId : null;
    if (id != null && !candidates.some((c) => c.id === id)) {
      // A hallucinated id is not a match; treat it as uncertainty, not as "none".
      return {
        itemMasterId: null,
        confident: false,
        reason: "model named a candidate that was not offered",
      };
    }
    return {
      itemMasterId: id,
      confident: parsed.confident === true,
      reason: (parsed.reason ?? "").slice(0, 300),
    };
  } catch (err) {
    // Unavailable, slow, quota-exhausted or unparseable: the caller must send
    // the line to review. Returning null is the whole safety property.
    logger.warn({ err }, "item-match: model unavailable — routing to review");
    return null;
  }
}
