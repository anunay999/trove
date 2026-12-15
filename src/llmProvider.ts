import { usageFrom } from "./tracing.js";
/**
 * One place that decides which LLM endpoint this deployment talks to.
 *
 * There are three LLM callers here — the chat answerer, the recall reranker and
 * the reconcile judge — and each had grown its own copy of the same question,
 * with three different answers. Chat preferred OpenRouter. Reranking and the
 * judge read OPENAI_API_KEY only, so on a deployment whose LLM key is an
 * OpenRouter one they were unconfigurable: enabling either meant either paying
 * OpenAI or inventing a per-caller key, which is how TROVE_RERANK_API_KEY and
 * TROVE_RERANK_BASE_URL briefly existed. Two variables to work around a
 * duplicated four-line resolver is the wrong trade; deleting the duplicate is
 * the right one, and it takes the variables with it.
 *
 * WHY EMBEDDINGS ARE NOT HERE. `OPENAI_API_KEY` is doing two unrelated jobs in
 * this codebase, and only one of them is "an LLM key". The other is the
 * embeddings key, where the provider is not a preference: the vectors already
 * in `embedding` were produced by a specific model at a specific width, and
 * pointing that at a different provider does not switch providers, it corrupts
 * a column. So embeddings keep reading OPENAI_API_KEY directly (src/embeddings.ts)
 * and nothing here should ever be wired into them.
 *
 * PRECEDENCE. TROVE_LLM_PROVIDER, when set, names the provider outright and an
 * unknown value or a missing key for it means no provider. Unset, BASETEN_API_KEY wins when present: naming it is a deliberate choice
 * of Baseten's OpenAI-compatible Model APIs. Otherwise OpenRouter wins when its key is present: one key, many cheap
 * models, same chat-completions shape. The exception is a deployment that has
 * named an endpoint on purpose — OPENAI_API_KEY *and* an explicit
 * OPENAI_BASE_URL — which is someone pointing at a specific gateway and must
 * not be silently moved.
 */

export type LlmProvider = {
  apiKey: string;
  /** No trailing slash, so callers can append `/chat/completions` safely. */
  baseUrl: string;
  /**
   * True when the endpoint is OpenRouter. Callers use it to pick a default
   * model id, because a bare "gpt-4o-mini" is an OpenAI id and OpenRouter
   * namespaces the same model as "openai/gpt-4o-mini".
   */
  openRouter: boolean;
  /** True when the endpoint is Baseten, whose model ids are namespaced like "zai-org/GLM-5.3-Flash". */
  baseten?: boolean;
};

const OPENROUTER_BASE = "https://openrouter.ai/api/v1";
const OPENAI_BASE = "https://api.openai.com/v1";
const BASETEN_BASE = "https://inference.baseten.co/v1";

/**
 * The endpoint for LLM calls, or null when this deployment has no LLM key at
 * all. Every caller stays independently opt-in: having a provider is not the
 * same as wanting chat, reranking or the judge, and each keeps its own flag.
 */
export function resolveLlmProvider(): LlmProvider | null {
  // TROVE_LLM_PROVIDER names the provider outright (baseten|openrouter|openai), so swapping is one variable; unset keeps the key-based order below.
  const choice = process.env.TROVE_LLM_PROVIDER?.trim().toLowerCase() || null;
  const basetenKey = process.env.BASETEN_API_KEY?.trim();
  const openRouterKey = process.env.OPENROUTER_API_KEY?.trim();
  const openAiKey = process.env.OPENAI_API_KEY?.trim();
  const explicitBase = process.env.OPENAI_BASE_URL?.trim();
  const baseten = (): LlmProvider | null => (basetenKey ? { apiKey: basetenKey, baseUrl: BASETEN_BASE, openRouter: false, baseten: true } : null);
  const openRouter = (): LlmProvider | null => (openRouterKey ? { apiKey: openRouterKey, baseUrl: OPENROUTER_BASE, openRouter: true } : null);
  const openAi = (): LlmProvider | null => (openAiKey ? { apiKey: openAiKey, baseUrl: (explicitBase || OPENAI_BASE).replace(/\/$/, ""), openRouter: false } : null);

  if (choice === "baseten") return baseten();
  if (choice === "openrouter") return openRouter();
  if (choice === "openai") return openAi();
  if (choice) return null;

  if (basetenKey) return baseten();
  const useOpenRouter = Boolean(openRouterKey) && (!openAiKey || !explicitBase);
  return useOpenRouter ? openRouter() : openAi();
}

/**
 * The same small utility model, named the way the resolved provider names it.
 *
 * Used as the default for the JSON-shaped utility calls — reranking, the
 * reconcile judge, vision OCR, and dream — which want a cheap, fast,
 * non-reasoning model and are all fail-open, so a provider that does not serve
 * this id degrades rather than failing. For custom OpenAI-compatible gateways
 * (non-default `OPENAI_BASE_URL` such as Ollama, vLLM, or DeepSeek), falls back
 * to `TROVE_CHAT_MODEL` when set so utility calls do not 404 on `"gpt-4o-mini"`.
 */
export function defaultUtilityModel(provider: LlmProvider): string {
  if (provider.baseten) return "deepseek-ai/DeepSeek-V4.1-Flash";
  if (provider.openRouter) return "openai/gpt-4o-mini";
  const isCustomGateway = provider.baseUrl.replace(/\/+$/, "") !== OPENAI_BASE;
  const chatModel = process.env.TROVE_CHAT_MODEL?.trim();
  if (isCustomGateway && chatModel) return chatModel;
  return "gpt-4o-mini";
}

const LLM_RETRY_DELAYS_MS = [250, 750];

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status === 502 || status === 503 || status === 504;
}

function isTransientFetchError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "TimeoutError" || error.name === "AbortError") return false;
  return error instanceof TypeError || /fetch failed|ECONNRESET|ETIMEDOUT|UND_ERR/i.test(error.message);
}

/**
 * POST one chat-completions request and return the response, or throw an error
 * carrying the provider's own words. Retries transient transport drops and
 * 429/502/503/504 responses within the caller's deadline.
 */
export async function llmFetch(
  provider: LlmProvider,
  request: { label: string; model: string; body: Record<string, unknown>; timeoutMs: number; signal?: AbortSignal },
): Promise<Response> {
  const startedAt = Date.now();
  const payload = JSON.stringify({ model: request.model, ...request.body });

  for (let attempt = 0; ; attempt += 1) {
    const remainingMs = request.timeoutMs - (Date.now() - startedAt);
    if (remainingMs <= 0) {
      throw new Error(`${request.label}: ${request.model} timed out after ${request.timeoutMs}ms`);
    }
    const deadline = AbortSignal.timeout(remainingMs);
    let response: Response;
    try {
      response = await fetch(`${provider.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${provider.apiKey}`,
          ...(provider.openRouter ? { "x-title": "Trove" } : {}),
        },
        signal: request.signal ? AbortSignal.any([request.signal, deadline]) : deadline,
        body: payload,
      });
    } catch (error) {
      const delay = LLM_RETRY_DELAYS_MS[attempt];
      if (
        delay !== undefined &&
        !request.signal?.aborted &&
        isTransientFetchError(error) &&
        request.timeoutMs - (Date.now() - startedAt) > delay + 1_000
      ) {
        await new Promise((resolve) => setTimeout(resolve, delay));
        continue;
      }
      throw error;
    }

    if (response.ok) return response;

    const detail = providerErrorMessage(await response.text().catch(() => ""));
    const delay = LLM_RETRY_DELAYS_MS[attempt];
    if (
      delay !== undefined &&
      !request.signal?.aborted &&
      isRetryableStatus(response.status) &&
      request.timeoutMs - (Date.now() - startedAt) > delay + 1_000
    ) {
      await new Promise((resolve) => setTimeout(resolve, delay));
      continue;
    }
    // A bare status is undiagnosable: an OpenRouter 403 is usually a data
    // policy that leaves no endpoint for the chosen model, which reads exactly
    // like a revoked key until you can see the body.
    throw new Error(`${request.label}: ${request.model} responded ${response.status}${detail ? ` — ${detail}` : ""}`);
  }
}

/** One non-streaming, JSON-object reply: the shape the reranker and the judge both ask for. */
export async function completeJson(
  provider: LlmProvider,
  request: { label: string; model: string; prompt: string; timeoutMs: number },
): Promise<{ reply: string; usage: { input: number; output: number } | undefined }> {
  const response = await llmFetch(provider, {
    label: request.label,
    model: request.model,
    timeoutMs: request.timeoutMs,
    body: { temperature: 0, response_format: { type: "json_object" }, messages: [{ role: "user", content: request.prompt }] },
  });
  const body = (await response.json()) as { choices?: Array<{ message?: { content?: string } }> };
  return { reply: body.choices?.[0]?.message?.content ?? "", usage: usageFrom(body) };
}

/**
 * The human-readable half of a provider's error body, bounded.
 *
 * OpenAI-compatible providers answer failures with `{"error":{"message":...}}`,
 * OpenRouter sometimes nests a second one under `error.metadata.raw`, and a
 * gateway in front of either may return plain text or HTML. Take the most
 * specific string available and cap it: this ends up in a notice a reader sees.
 */
export function providerErrorMessage(body: string): string {
  const text = body.trim();
  if (!text) return "";
  try {
    const parsed = JSON.parse(text) as {
      error?: { message?: unknown; metadata?: { raw?: unknown } };
      message?: unknown;
    };
    const raw = parsed.error?.metadata?.raw;
    const candidate = [parsed.error?.message, raw, parsed.message]
      .find((value) => typeof value === "string" && value.trim().length > 0);
    if (typeof candidate === "string") return truncate(candidate.trim());
  } catch {
    // Not JSON: a gateway's text or HTML. Fall through to the raw body.
  }
  return truncate(text.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim());
}

function truncate(value: string): string {
  return value.length > 300 ? `${value.slice(0, 300)}…` : value;
}
