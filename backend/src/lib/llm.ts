/**
 * LLM classifier for categorisation. Provider is chosen by env:
 *   AI_PROVIDER=anthropic (default) | openai | off
 *   anthropic: ANTHROPIC_API_KEY, AI_MODEL (default claude-opus-5-5)
 *   openai:    AI_API_KEY, AI_MODEL, AI_BASE_URL (default https://api.openai.com/v1); any
 *              OpenAI-compatible /chat/completions endpoint works.
 * Returns null when no provider is configured; categorisation then runs rules and history only.
 */
import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod/v4";
import type { LlmAnswer, LlmClassifier, LlmRequest } from "./categorize.ts";

const DEFAULT_ANTHROPIC_MODEL = "claude-opus-5-5";
// Thinking is always on for current Claude models and counts toward max_tokens; this leaves
// room for it plus ~40 short answers. A truncated batch is dropped, not partially applied.
const MAX_OUTPUT_TOKENS = 8000;
// One Analyze click runs inside one HTTP request; a slow provider must not hold it for minutes.
const REQUEST_TIMEOUT_MS = 45_000;

const SYSTEM_PROMPT = `You categorise personal bank transactions for a household budget in Norway.
For each item, pick exactly one category from the provided list, or "none" if nothing fits.
Use the category descriptions as the owner's criteria. "hints" are the owner's own earlier
categorised purchases with similar text; follow them unless the item clearly differs.
Amounts are in NOK; negative means money out. Merchant text comes from bank exports and may
be truncated or contain terminal codes.
confidence is 0-1: 0.9+ only for unambiguous merchants, 0.5-0.8 for reasonable guesses,
below 0.5 when unsure. reason is one short sentence (max 12 words) naming the evidence.
Return one result per item, using the item's "i".`;

const answerShape = (values: [string, ...string[]]) =>
  z.object({
    results: z.array(z.object({
      i: z.number().int(),
      category: z.enum(values),
      confidence: z.number(),
      reason: z.string(),
    })),
  });

/** Category is constrained to the user's category names plus "none". */
function answerSchema(categoryNames: string[]): ReturnType<typeof answerShape> {
  return answerShape(["none", ...new Set(categoryNames)]);
}

function userMessage(req: LlmRequest): string {
  return JSON.stringify({ categories: req.categories, items: req.items });
}

export function anthropicClassifier(apiKey: string, model: string): LlmClassifier {
  const client = new Anthropic({ apiKey, timeout: REQUEST_TIMEOUT_MS, maxRetries: 0 });
  return async (req: LlmRequest): Promise<LlmAnswer[]> => {
    const response = await client.beta.messages.parse({
      model,
      // Server-side refusal fallback where the model supports it (not Haiku).
      ...(/haiku/.test(model)
        ? {}
        : { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const }),
      max_tokens: MAX_OUTPUT_TOKENS,
      output_config: {
        effort: "low",
        format: zodOutputFormat(answerSchema(req.categories.map((c) => c.name))),
      },
      system: SYSTEM_PROMPT,
      messages: [{ role: "user", content: userMessage(req) }],
    });
    if (response.stop_reason !== "end_turn" || !response.parsed_output) {
      throw new Error(`LLM batch unusable: stop_reason=${response.stop_reason}`);
    }
    return response.parsed_output.results;
  };
}

export function openAiCompatibleClassifier(
  baseUrl: string,
  apiKey: string,
  model: string,
): LlmClassifier {
  return async (req: LlmRequest): Promise<LlmAnswer[]> => {
    const response = await fetch(`${baseUrl.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model,
        max_tokens: MAX_OUTPUT_TOKENS,
        response_format: { type: "json_object" },
        messages: [
          {
            role: "system",
            content: `${SYSTEM_PROMPT}\nAnswer with JSON: {"results":[{"i":0,"category":"...",` +
              `"confidence":0.0,"reason":"..."}]}`,
          },
          { role: "user", content: userMessage(req) },
        ],
      }),
    });
    if (!response.ok) {
      // Status only: some providers echo the prompt (merchant text) in error bodies.
      throw new Error(`LLM request failed: HTTP ${response.status}`);
    }
    const body = await response.json();
    const content = body?.choices?.[0]?.message?.content;
    if (typeof content !== "string") throw new Error("LLM response has no content");
    return answerSchema(req.categories.map((c) => c.name)).parse(JSON.parse(content)).results;
  };
}

/** The configured classifier, or null when AI categorisation is off or has no key. */
export function classifierFromEnv(): LlmClassifier | null {
  const provider = (Deno.env.get("AI_PROVIDER") ?? "anthropic").toLowerCase();
  const model = Deno.env.get("AI_MODEL");
  if (provider === "anthropic") {
    const key = Deno.env.get("ANTHROPIC_API_KEY");
    return key ? anthropicClassifier(key, model || DEFAULT_ANTHROPIC_MODEL) : null;
  }
  if (provider === "openai") {
    const key = Deno.env.get("AI_API_KEY");
    if (!key || !model) return null;
    return openAiCompatibleClassifier(
      Deno.env.get("AI_BASE_URL") || "https://api.openai.com/v1",
      key,
      model,
    );
  }
  return null;
}
