import { createHash } from "node:crypto";
import { observe, type Recorder } from "./tracing.js";

export type EmbeddingProvider = {
  model: string;
  dimensions: number;
  embed(input: string[]): Promise<number[][]>;
};

export const DEFAULT_EMBEDDING_MODEL = "text-embedding-3-small";
export const EMBEDDING_DIMENSIONS = 1536;
const DEFAULT_EMBEDDING_BASE_URL = "https://api.openai.com/v1";

export function createEmbeddingProviderFromEnv(): EmbeddingProvider | null {
  const provider = process.env.TROVE_EMBEDDING_PROVIDER?.trim().toLowerCase();
  if (provider === "none") return null;
  if (provider === "fake") return new FakeEmbeddingProvider();
  // Anything other than unset or "openai" leaves semantic search disabled rather than
  // crashing callers that probe for a provider.
  if (provider && provider !== "openai") return null;

  const dedicatedApiKey = process.env.TROVE_EMBEDDING_API_KEY?.trim();
  const apiKey = dedicatedApiKey || process.env.OPENAI_API_KEY?.trim();
  if (!apiKey) return null;

  const baseUrl =
    process.env.TROVE_EMBEDDING_BASE_URL?.trim()
    || (dedicatedApiKey ? DEFAULT_EMBEDDING_BASE_URL : process.env.OPENAI_BASE_URL?.trim() || DEFAULT_EMBEDDING_BASE_URL);

  return new OpenAiEmbeddingProvider({
    apiKey,
    baseUrl,
    model: DEFAULT_EMBEDDING_MODEL,
    dimensions: EMBEDDING_DIMENSIONS,
  });
}

/** Per-request ceiling for an embeddings call. See the fetch in OpenAiEmbeddingProvider. */
const EMBEDDING_TIMEOUT_MS = 60_000;
/** How much of each embedded text a trace carries. Enough to recognise it. */
const EMBEDDING_TRACE_CHARS = 300;

function embeddingTimeoutMs(): number {
  return EMBEDDING_TIMEOUT_MS;
}

export function vectorLiteral(values: number[]): string {
  return `[${values.map((value) => {
    if (!Number.isFinite(value)) throw new Error("Embedding contained a non-finite value.");
    return String(value);
  }).join(",")}]`;
}

export function cosineSimilarity(left: number[], right: number[]): number {
  const length = Math.min(left.length, right.length);
  let dot = 0;
  let normLeft = 0;
  let normRight = 0;
  for (let index = 0; index < length; index += 1) {
    const a = left[index] ?? 0;
    const b = right[index] ?? 0;
    dot += a * b;
    normLeft += a * a;
    normRight += b * b;
  }
  if (normLeft === 0 || normRight === 0) return 0;
  return dot / (Math.sqrt(normLeft) * Math.sqrt(normRight));
}

/**
 * Deterministic offline provider for tests and local development: each
 * lowercase alphanumeric token maps to a sha256-seeded pseudo-random vector,
 * a text is the L2-normalized average of its token vectors. Stable across
 * processes (no Math.random, no network); texts sharing tokens land closer
 * together, so cosine thresholds behave meaningfully.
 */
export class FakeEmbeddingProvider implements EmbeddingProvider {
  readonly model = "fake";
  readonly dimensions = EMBEDDING_DIMENSIONS;
  private readonly tokenVectors = new Map<string, number[]>();

  async embed(input: string[]): Promise<number[][]> {
    const normalized = input.map(normalizeEmbeddingInput);
    if (normalized.length !== input.length || normalized.some((value) => value.length === 0)) {
      throw new Error("Embedding input cannot be empty.");
    }
    return normalized.map((text) => this.embedText(text));
  }

  private embedText(text: string): number[] {
    const tokens = text.toLowerCase().match(/[a-z0-9]+/g) ?? [text.toLowerCase()];
    const accumulator = Array.from({ length: this.dimensions }, () => 0);
    for (const token of tokens) {
      const vector = this.vectorForToken(token);
      for (let index = 0; index < this.dimensions; index += 1) {
        accumulator[index] = (accumulator[index] ?? 0) + (vector[index] ?? 0);
      }
    }
    let sumSquares = 0;
    for (const value of accumulator) sumSquares += value * value;
    const norm = Math.sqrt(sumSquares);
    if (norm === 0) return accumulator;
    return accumulator.map((value) => value / norm);
  }

  private vectorForToken(token: string): number[] {
    const cached = this.tokenVectors.get(token);
    if (cached) return cached;
    const vector = Array.from({ length: this.dimensions }, () => 0);
    let filled = 0;
    let counter = 0;
    while (filled < this.dimensions) {
      const block = createHash("sha256").update(`trove-fake-embedding:${token}:${counter}`).digest();
      for (let offset = 0; offset + 4 <= block.length && filled < this.dimensions; offset += 4) {
        vector[filled] = (block.readUInt32LE(offset) / 0xffffffff) * 2 - 1;
        filled += 1;
      }
      counter += 1;
    }
    this.tokenVectors.set(token, vector);
    return vector;
  }
}

function normalizeEmbeddingInput(input: string): string {
  return input.replace(/\s+/g, " ").trim().slice(0, 24_000);
}

const EMBED_CACHE_CAP = 1_000;
const EMBED_CACHE_MAX_BATCH = 4;
const EMBED_RETRY_DELAYS_MS = [250, 750];

function isRetryableEmbedStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class OpenAiEmbeddingProvider implements EmbeddingProvider {
  readonly model: string;
  readonly dimensions: number;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  /** Bounded LRU cache for small query-side batches (recall, reconcile, similar). */
  private readonly queryCache = new Map<string, number[]>();

  constructor(options: { apiKey: string; baseUrl: string; model: string; dimensions: number }) {
    this.apiKey = options.apiKey;
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.model = options.model;
    this.dimensions = options.dimensions;
    if (this.dimensions !== EMBEDDING_DIMENSIONS) {
      throw new Error(`Trove embedding table currently requires ${EMBEDDING_DIMENSIONS}-dimensional vectors.`);
    }
  }

  private getCached(text: string): number[] | undefined {
    const hit = this.queryCache.get(text);
    if (!hit) return undefined;
    // Refresh LRU order.
    this.queryCache.delete(text);
    this.queryCache.set(text, hit);
    return hit;
  }

  private putCached(text: string, vector: number[]): void {
    this.queryCache.delete(text);
    this.queryCache.set(text, vector);
    if (this.queryCache.size > EMBED_CACHE_CAP) {
      const oldest = this.queryCache.keys().next();
      if (!oldest.done) this.queryCache.delete(oldest.value);
    }
  }

  async embed(input: string[]): Promise<number[][]> {
    const normalized = input.map(normalizeEmbeddingInput).filter(Boolean);
    if (normalized.length !== input.length) {
      throw new Error("Embedding input cannot be empty.");
    }

    const useCache = normalized.length <= EMBED_CACHE_MAX_BATCH;
    if (useCache) {
      const hits: Array<number[] | undefined> = normalized.map((text) => this.getCached(text));
      if (hits.every((vec): vec is number[] => vec !== undefined)) {
        return hits;
      }
    }

    // A bare fetch() has no timeout: if the connection stalls, the promise
    // never settles. Inside a job that means runJob() never reaches finishJob(),
    // so the row stays 'running' forever and its dedupe key blocks every later
    // job of that kind. That is exactly how embedding refresh froze in
    // production for six days. Failing is recoverable (the job retries with
    // backoff); hanging is not.
    const vectors = await observe("embed", {
      asType: "embedding",
      // The texts themselves, not a count: an embedding you cannot see the
      // input of is untraceable when a vector comes back wrong. Truncated,
      // because a chunk can be thousands of characters and the trace is for
      // recognising the input, not for storing a second copy of the corpus.
      input: normalized.map((text) => text.slice(0, EMBEDDING_TRACE_CHARS)),
      metadata: { model: this.model, dimensions: this.dimensions, texts: normalized.length },
    }, async (recorder) => {
      recorder.update({ model: this.model });
      return this.embedWithRetry(input, normalized, recorder);
    });

    if (useCache) {
      for (let i = 0; i < normalized.length; i += 1) {
        const text = normalized[i];
        const vec = vectors[i];
        if (text && vec) this.putCached(text, vec);
      }
    }
    return vectors;
  }

  private async embedWithRetry(input: string[], normalized: string[], recorder: Recorder): Promise<number[][]> {
    let lastError: unknown;
    for (let attempt = 0; attempt <= EMBED_RETRY_DELAYS_MS.length; attempt += 1) {
      try {
        return await this.embedOnce(input, normalized, recorder);
      } catch (error) {
        lastError = error;
        const retryable = error instanceof RetryableEmbedError || isTransientNetworkError(error);
        if (!retryable || attempt >= EMBED_RETRY_DELAYS_MS.length) throw error;
        await sleep(EMBED_RETRY_DELAYS_MS[attempt]!);
      }
    }
    throw lastError;
  }

  private async embedOnce(input: string[], normalized: string[], recorder: Recorder): Promise<number[][]> {
    const response = await fetch(`${this.baseUrl}/embeddings`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        input: normalized,
        model: this.model,
        dimensions: this.dimensions,
      }),
      signal: AbortSignal.timeout(embeddingTimeoutMs()),
    });

    if (!response.ok) {
      const message = `OpenAI embeddings request failed with ${response.status}: ${await response.text()}`;
      if (isRetryableEmbedStatus(response.status)) throw new RetryableEmbedError(message);
      throw new Error(message);
    }

    const json = await response.json() as {
      data?: Array<{ index: number; embedding: number[] }>;
      usage?: { prompt_tokens?: number };
    };
    const promptTokens = Number(json.usage?.prompt_tokens);
    if (Number.isFinite(promptTokens)) {
      // Embeddings bill on input alone; reporting a zero output keeps the cost
      // arithmetic honest rather than leaving the field absent.
      recorder.update({ usageDetails: { input: promptTokens, output: 0 } });
    }
    const embeddings = [...(json.data ?? [])].sort((left, right) => left.index - right.index).map((item) => item.embedding);
    if (embeddings.length !== input.length) {
      throw new Error(`Embedding response length mismatch: expected ${input.length}, got ${embeddings.length}.`);
    }
    for (const embedding of embeddings) {
      if (embedding.length !== this.dimensions) {
        throw new Error(`Embedding dimension mismatch: expected ${this.dimensions}, got ${embedding.length}.`);
      }
    }
    return embeddings;
  }
}

class RetryableEmbedError extends Error {}

function isTransientNetworkError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "TimeoutError" || error.name === "AbortError") return false;
  return error instanceof TypeError || /fetch failed|ECONNRESET|ETIMEDOUT|UND_ERR/i.test(error.message);
}
