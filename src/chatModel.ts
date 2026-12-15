/**
 * The answering model for graph chat — the small, cheap half of the feature.
 *
 * Graph chat exists to SHOW retrieval: a question dims the graph and the nodes
 * light up in the order recall actually touches them. The model that turns the
 * resulting pack into a sentence is the least interesting part of that, and it
 * is deliberately built to be the most disposable:
 *
 * - PROVIDER INTERFACE. `GraphChatModel` is a tiny object with a name and a
 *   token stream, injected at the call site, so tests answer questions with
 *   zero network (tests/graph-chat.test.ts).
 * - AUTO-ENABLED WITH AN LLM KEY. Whenever `resolveLlmProvider()` finds a
 *   configured provider key, graph chat works out of the box.
 * - FAIL VISIBLE, NOT FAIL OPEN. Unlike the reranker, a missing model here is
 *   not something to paper over — the endpoint still runs the real recall,
 *   still streams the whole traversal, and still returns the pack, and says in
 *   so many words that no model is configured. The graph demonstration works
 *   without a model; only the prose is missing.
 * - CHEAP BY INTENT. Set `OPENROUTER_API_KEY` alone and that is the whole
 *   configuration: one key for many cheap models, the same chat-completions
 *   shape, and the base URL and model both default to OpenRouter's. Any other
 *   OpenAI-compatible endpoint works the same way — point `OPENAI_BASE_URL` at
 *   the provider and name the model in `TROVE_CHAT_MODEL` (see .env.example).
 *   Without OpenRouter the default is `gpt-4o-mini` in the classic body shape:
 *   cheap, resolves against the DEFAULT base URL, and the shape DeepSeek and
 *   GLM speak. A provider-specific default would 404 for anyone who set only
 *   `OPENAI_API_KEY`, and a reasoning-shaped default would 400 against the very
 *   providers this feature is aimed at.
 * - BOUNDED PROMPT. The model sees a bounded slice of prior conversation turns
 *   plus the current turn's recall pack, and nothing else: no graph dump, no
 *   second retrieval. The pack is already token-budgeted by `performRecall`,
 *   CHAT_PACK_CHARS is a backstop for a caller that raised that budget, and
 *   CHAT_HISTORY_CHARS caps how much prior dialogue rides into the prompt.
 */

import type { GraphChatHistoryMessage } from "./contracts.js";
import type { RecallResult } from "./graphCore.js";
import { llmFetch, resolveLlmProvider } from "./llmProvider.js";

export type ChatMessage = { role: "system" | "user" | "assistant"; content: string };

/**
 * A streaming answerer. `name` is surfaced to the viewer so the page can say
 * which model spoke; `stream` yields answer text as it arrives and must stop
 * promptly when `signal` aborts.
 */
export type GraphChatModel = {
  readonly name: string;
  stream(input: { messages: ChatMessage[]; signal: AbortSignal }): AsyncIterable<string>;
};

/** Hard ceiling on the grounding text, whatever token budget recall was given. */
export const CHAT_PACK_CHARS = 24_000;
/** Hard ceiling on prior conversation history included in the prompt. */
export const CHAT_HISTORY_CHARS = 8_000;
/** The answer is a paragraph or two over a small pack; nothing needs more. */
const CHAT_MAX_OUTPUT_TOKENS = 700;
/** Whole-answer deadline. Generous next to the reranker's 2s: this one streams. */
const CHAT_TIMEOUT_MS = 45_000;

export function chatTimeoutMs(): number {
  return CHAT_TIMEOUT_MS;
}

/**
 * Why an answer came back empty, said usefully.
 *
 * `length` with nothing written means the output cap was consumed before the
 * first visible token (for example, a reasoning model spending its output
 * budget thinking).
 */
export function emptyAnswerMessage(
  model: string,
  finishReason: string | null,
): string {
  if (finishReason === "length") {
    return `${model} spent its whole output budget before writing any answer text. `
      + "Use a non-reasoning model via TROVE_CHAT_MODEL or lower the recall tokenBudget.";
  }
  return `${model} returned no answer text${finishReason ? ` (finished: ${finishReason})` : ""}.`;
}

const SYSTEM_PROMPT = [
  "You answer questions from a personal memory graph.",
  "",
  "The CONTEXT in the latest user message is everything retrieved for this question.",
  "Rules:",
  "- Answer ONLY from the context and what was already cited in prior turns of this conversation. Never add facts from your own knowledge.",
  "- Cite every claim with the slug of the note it came from, written as [[slug]], inline, using only slugs listed under NOTES YOU MAY CITE in the latest message.",
  "- If earlier turns are present, use them to understand follow-up questions and keep continuity.",
  "- If the context does not answer the question, say so plainly and name what it does cover.",
  "- Be brief: a short paragraph, or a few lines. No preamble, no restating the question.",
].join("\n");

/**
 * The citation index. The rendered pack heads each atom with its title and
 * slug, but a model told to "cite the notes you used" cites far more reliably
 * from an explicit list of the exact tokens it is allowed to write.
 */
export function citationIndex(recall: RecallResult): string {
  return recall.atoms.map((atom) => `[[${atom.node.slug}]] — ${atom.node.title}`).join("\n");
}

/**
 * Keep the most recent conversation turns that fit within `maxChars`, returned
 * in chronological order. Older turns drop first so the immediate context of a
 * follow-up survives even in a long thread.
 */
export function trimChatHistory(
  history: readonly GraphChatHistoryMessage[],
  maxChars = CHAT_HISTORY_CHARS,
): ChatMessage[] {
  const kept: ChatMessage[] = [];
  let spent = 0;
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const entry = history[i];
    if (!entry) continue;
    const content = entry.content.trim();
    if (!content) continue;
    if (spent + content.length > maxChars) {
      if (kept.length === 0 && maxChars > 1) {
        kept.push({ role: entry.role, content: `${content.slice(0, maxChars - 1)}…` });
      }
      break;
    }
    spent += content.length;
    kept.push({ role: entry.role, content });
  }
  return kept.reverse();
}

export function buildChatMessages(
  question: string,
  recall: RecallResult,
  history: readonly GraphChatHistoryMessage[] = [],
): ChatMessage[] {
  const pack = recall.context.length > CHAT_PACK_CHARS
    ? `${recall.context.slice(0, CHAT_PACK_CHARS)}\n…`
    : recall.context;
  const prior = history.length > 0 ? trimChatHistory(history) : [];
  return [
    { role: "system", content: SYSTEM_PROMPT },
    ...prior,
    {
      role: "user",
      content: [
        `QUESTION: ${question}`,
        "",
        "NOTES YOU MAY CITE:",
        citationIndex(recall) || "(none)",
        "",
        "CONTEXT:",
        pack,
      ].join("\n"),
    },
  ];
}

/**
 * Which slugs from the pack the answer actually cited.
 *
 * The graph lights a node as "cited" only when its slug appears in the answer
 * text, and only when that slug is in the pack — a model that invents
 * `[[some-note]]` lights nothing, and a slug the pack never carried can never
 * be matched. Highlighting is downstream of the model's own words, never of
 * "these are the atoms we sent it".
 */
export function citedSlugs(answer: string, packSlugs: Iterable<string>): Set<string> {
  const known = new Set(packSlugs);
  const cited = new Set<string>();
  for (const match of answer.matchAll(/\[\[([^\]\n]{1,200})\]\]/g)) {
    const slug = (match[1] ?? "").trim();
    if (known.has(slug)) cited.add(slug);
  }
  return cited;
}

/**
 * Pull `delta.content` out of one OpenAI-compatible SSE frame. Returns null for
 * `[DONE]`, keepalives, and anything without a text delta — providers differ in
 * what else they put on the wire (reasoning deltas, usage frames), and none of
 * it belongs in the answer.
 */
/**
 * The `finish_reason` on one SSE frame, if it carries one.
 *
 * Worth reading because "length" is the difference between a model that had
 * nothing to say and one that was cut off mid-thought — and on a reasoning
 * model those are the same silence from the outside.
 */
function parseChatFrame(frame: string): { delta: string | null; finishReason: string | null } {
  const data = frame
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .join("");
  if (!data || data === "[DONE]") return { delta: null, finishReason: null };
  try {
    const parsed = JSON.parse(data) as {
      choices?: Array<{ finish_reason?: unknown; delta?: { content?: unknown } }>;
    };
    const choice = parsed.choices?.[0];
    const reason = choice?.finish_reason;
    const content = choice?.delta?.content;
    return {
      finishReason: typeof reason === "string" && reason.length > 0 ? reason : null,
      delta: typeof content === "string" && content.length > 0 ? content : null,
    };
  } catch {
    return { delta: null, finishReason: null };
  }
}

export function parseChatFinishReason(frame: string): string | null {
  return parseChatFrame(frame).finishReason;
}

export function parseChatDelta(frame: string): string | null {
  return parseChatFrame(frame).delta;
}

/**
 * Build the answering model from the environment, or null when no LLM provider
 * is configured.
 */
export function createGraphChatModelFromEnv(): GraphChatModel | null {
  // Which endpoint, and the OpenRouter-first rule, live in src/llmProvider.ts —
  // shared with the reranker and the judge so the three cannot drift apart.
  // The default MODEL stays here: chat wants a conversational model, and the
  // other two want a small JSON-shaped one.
  const provider = resolveLlmProvider();
  if (!provider) return null;
  const model = process.env.TROVE_CHAT_MODEL?.trim()
    || (provider.baseten ? "zai-org/GLM-5.3-Flash" : provider.openRouter ? "meta/muse-spark-1.3-contributor" : "gpt-4o-mini");

  return {
    name: model,
    async *stream({ messages, signal }) {
      // Two deadlines, one signal: the caller's (the browser hung up) and ours
      // (the provider went quiet). Either one releases the socket below.
      const response = await llmFetch(provider, {
        label: "graph chat",
        model,
        timeoutMs: chatTimeoutMs(),
        signal,
        body: {
          stream: true,
          messages,
          max_tokens: CHAT_MAX_OUTPUT_TOKENS,
          temperature: 0.2,
        },
      });
      if (!response.body) throw new Error(`graph chat: ${model} returned no body`);
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      // A reasoning model can spend its whole output budget thinking and emit
      // no answer at all: the stream closes cleanly, every frame carries a
      // reasoning delta and none carries content, and the page renders nothing
      // with nothing to explain it. Watch for that exact shape.
      let emitted = 0;
      let finishReason: string | null = null;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          // Frames are blank-line delimited (LF or CRLF); a partial tail stays in the buffer.
          const parts = buffer.split(/\r?\n\r?\n/);
          buffer = parts.pop() ?? "";
          for (const frame of parts) {
            const parsed = parseChatFrame(frame);
            if (parsed.finishReason) finishReason = parsed.finishReason;
            if (parsed.delta !== null) {
              emitted += parsed.delta.length;
              yield parsed.delta;
            }
          }
        }
        if (buffer) {
          const parsed = parseChatFrame(buffer);
          if (parsed.finishReason) finishReason = parsed.finishReason;
          if (parsed.delta !== null) {
            emitted += parsed.delta.length;
            yield parsed.delta;
          }
        }
        if (emitted === 0) throw new Error(emptyAnswerMessage(model, finishReason));
      } finally {
        // Reached on a normal end AND on generator.return() — the consumer
        // going away must close the upstream connection, not orphan it.
        await reader.cancel().catch(() => undefined);
      }
    },
  };
}
