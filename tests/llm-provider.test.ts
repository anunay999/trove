import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { completeJson, defaultUtilityModel, llmFetch, resolveLlmProvider } from "../src/llmProvider.js";
import {
  createEmbeddingProviderFromEnv,
  DEFAULT_EMBEDDING_MODEL,
  EMBEDDING_DIMENSIONS,
  vectorLiteral,
} from "../src/embeddings.js";
import { withEnv } from "./helpers.js";

/**
 * One resolver, three callers. Chat, reranking and the reconcile judge each had
 * their own copy of this question and gave three different answers, which is how
 * two callers ended up unconfigurable on a deployment whose LLM key is an
 * OpenRouter one. These pin the single answer.
 */

const CLEAR = {
  TROVE_LLM_PROVIDER: undefined,
  TROVE_CHAT_MODEL: undefined,
  BASETEN_API_KEY: undefined,
  OPENAI_API_KEY: undefined,
  OPENROUTER_API_KEY: undefined,
  OPENAI_BASE_URL: undefined,
  TROVE_EMBEDDING_PROVIDER: undefined,
  TROVE_EMBEDDING_API_KEY: undefined,
  TROVE_EMBEDDING_BASE_URL: undefined,
};

describe("llm provider resolution", () => {
  it("is null when the deployment has no LLM key at all", () => {
    withEnv(CLEAR, () => assert.equal(resolveLlmProvider(), null));
  });

  it("prefers OpenRouter, because it is the cheap key", () => {
    withEnv({ ...CLEAR, OPENROUTER_API_KEY: "or-1", OPENAI_API_KEY: "sk-1" }, () => {
      const provider = resolveLlmProvider();
      assert.equal(provider?.apiKey, "or-1");
      assert.equal(provider?.baseUrl, "https://openrouter.ai/api/v1");
      assert.equal(provider?.openRouter, true);
    });
  });

  it("always uses OpenRouter base URL even when OPENAI_BASE_URL is set without OPENAI_API_KEY", () => {
    withEnv({
      ...CLEAR,
      OPENROUTER_API_KEY: "or-1",
      OPENAI_BASE_URL: "http://localhost:11434/v1",
    }, () => {
      const provider = resolveLlmProvider();
      assert.equal(provider?.apiKey, "or-1");
      assert.equal(provider?.baseUrl, "https://openrouter.ai/api/v1");
      assert.equal(provider?.openRouter, true);
    });
  });

  it("falls back to OpenAI when that is the only key", () => {
    withEnv({ ...CLEAR, OPENAI_API_KEY: "sk-1" }, () => {
      const provider = resolveLlmProvider();
      assert.equal(provider?.apiKey, "sk-1");
      assert.equal(provider?.baseUrl, "https://api.openai.com/v1");
      assert.equal(provider?.openRouter, false);
    });
  });

  it("does not move a deployment that named its own endpoint", () => {
    // OPENAI_API_KEY plus an explicit base is someone pointing at a specific
    // gateway. Silently redirecting that to OpenRouter would be the resolver
    // overruling a deliberate choice.
    withEnv({
      ...CLEAR,
      OPENAI_API_KEY: "sk-1",
      OPENROUTER_API_KEY: "or-1",
      OPENAI_BASE_URL: "https://api.deepseek.com/v1",
    }, () => {
      const provider = resolveLlmProvider();
      assert.equal(provider?.apiKey, "sk-1");
      assert.equal(provider?.baseUrl, "https://api.deepseek.com/v1");
      assert.equal(provider?.openRouter, false);
    });
  });

  it("trims the trailing slash, so callers can append a path", () => {
    withEnv({ ...CLEAR, OPENAI_API_KEY: "sk-1", OPENAI_BASE_URL: "https://gateway.example/v1/" }, () => {
      assert.equal(resolveLlmProvider()?.baseUrl, "https://gateway.example/v1");
    });
  });

  it("uses Baseten when its key is set, over OpenRouter and OpenAI", () => {
    withEnv({ ...CLEAR, BASETEN_API_KEY: "bt", OPENROUTER_API_KEY: "or", OPENAI_API_KEY: "oa" }, () => {
      const provider = resolveLlmProvider();
      assert.equal(provider?.apiKey, "bt");
      assert.equal(provider?.baseUrl, "https://inference.baseten.co/v1");
      assert.equal(provider?.baseten, true);
      assert.equal(provider?.openRouter, false);
      assert.equal(defaultUtilityModel(provider!), "deepseek-ai/DeepSeek-V4.1-Flash");
    });
  });

  it("swaps provider with TROVE_LLM_PROVIDER alone, keeping every key in place", () => {
    const keys = { ...CLEAR, BASETEN_API_KEY: "bt", OPENROUTER_API_KEY: "or", OPENAI_API_KEY: "oa" };
    withEnv({ ...keys, TROVE_LLM_PROVIDER: "openrouter" }, () => {
      assert.equal(resolveLlmProvider()?.apiKey, "or");
      assert.equal(resolveLlmProvider()?.baseUrl, "https://openrouter.ai/api/v1");
    });
    withEnv({ ...keys, TROVE_LLM_PROVIDER: "openai" }, () => assert.equal(resolveLlmProvider()?.apiKey, "oa"));
    withEnv({ ...keys, TROVE_LLM_PROVIDER: " Baseten " }, () => assert.equal(resolveLlmProvider()?.baseten, true));
  });

  it("names no provider when the chosen one has no key or the choice is unknown", () => {
    withEnv({ ...CLEAR, OPENROUTER_API_KEY: "or", TROVE_LLM_PROVIDER: "baseten" }, () => assert.equal(resolveLlmProvider(), null));
    withEnv({ ...CLEAR, OPENROUTER_API_KEY: "or", TROVE_LLM_PROVIDER: "anthropic" }, () => assert.equal(resolveLlmProvider(), null));
  });

  it("names the utility model the way the resolved provider names it", () => {
    withEnv(CLEAR, () => {
      assert.equal(
        defaultUtilityModel({ apiKey: "x", baseUrl: "y", openRouter: true }),
        "openai/gpt-4o-mini",
      );
      assert.equal(
        defaultUtilityModel({ apiKey: "x", baseUrl: "y", openRouter: false }),
        "gpt-4o-mini",
      );
    });
  });

  it("falls back to TROVE_CHAT_MODEL for custom OpenAI-compatible gateways, keeping gpt-4o-mini on standard OpenAI (including trailing slash)", () => {
    withEnv({ ...CLEAR, TROVE_CHAT_MODEL: "llama3.2:latest" }, () => {
      assert.equal(
        defaultUtilityModel({ apiKey: "ollama", baseUrl: "http://localhost:11434/v1", openRouter: false }),
        "llama3.2:latest",
      );
      assert.equal(
        defaultUtilityModel({ apiKey: "sk-1", baseUrl: "https://api.openai.com/v1", openRouter: false }),
        "gpt-4o-mini",
      );
      assert.equal(
        defaultUtilityModel({ apiKey: "sk-1", baseUrl: "https://api.openai.com/v1/", openRouter: false }),
        "gpt-4o-mini",
      );
      assert.equal(
        defaultUtilityModel({ apiKey: "or-1", baseUrl: "https://openrouter.ai/api/v1", openRouter: true }),
        "openai/gpt-4o-mini",
      );
    });

    withEnv({
      ...CLEAR,
      OPENAI_API_KEY: "sk-1",
      OPENAI_BASE_URL: "https://api.openai.com/v1/",
      TROVE_CHAT_MODEL: "llama3.2:latest",
    }, () => {
      const provider = resolveLlmProvider();
      assert.ok(provider);
      assert.equal(defaultUtilityModel(provider), "gpt-4o-mini");
    });
  });

  it("sends x-title only for OpenRouter and never sends a hardcoded mytrove.in referer", async () => {
    const seenHeaders: Array<Record<string, string>> = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, init?: { headers?: Record<string, string> }) => {
      seenHeaders.push(init?.headers ?? {});
      return new Response(JSON.stringify({ choices: [{ message: { content: "{}" } }] }), { status: 200 });
    }) as unknown as typeof globalThis.fetch;
    try {
      await llmFetch(
        { apiKey: "or-1", baseUrl: "https://openrouter.ai/api/v1", openRouter: true },
        { label: "test", model: "openai/gpt-4o-mini", body: {}, timeoutMs: 5_000 },
      );
      await llmFetch(
        { apiKey: "sk-1", baseUrl: "https://api.openai.com/v1", openRouter: false },
        { label: "test", model: "gpt-4o-mini", body: {}, timeoutMs: 5_000 },
      );
    } finally {
      globalThis.fetch = realFetch;
    }

    assert.equal(seenHeaders[0]?.["x-title"], "Trove");
    assert.equal(seenHeaders[0]?.["http-referer"], undefined);
    assert.equal(seenHeaders[1]?.["x-title"], undefined);
    assert.equal(seenHeaders[1]?.["http-referer"], undefined);
  });

  it("llmFetch retries 429/502/503/504, throws immediately on 400/401/403, and respects AbortSignal", async () => {
    const provider = { apiKey: "sk-1", baseUrl: "https://api.openai.com/v1", openRouter: false };
    const realFetch = globalThis.fetch;

    try {
      // 1. Retries on 429 then 502 and succeeds on 3rd attempt.
      const statusesA = [429, 502, 200];
      let callsA = 0;
      globalThis.fetch = (async () => {
        const status = statusesA[callsA] ?? 200;
        callsA += 1;
        return new Response(status === 200 ? "{}" : JSON.stringify({ error: { message: `err ${status}` } }), { status });
      }) as unknown as typeof globalThis.fetch;
      const resA = await llmFetch(provider, { label: "retry-a", model: "gpt-4o-mini", body: {}, timeoutMs: 10_000 });
      assert.equal(resA.status, 200);
      assert.equal(callsA, 3);

      // 2. Retries on 503 then 504 and succeeds on 3rd attempt.
      const statusesB = [503, 504, 200];
      let callsB = 0;
      globalThis.fetch = (async () => {
        const status = statusesB[callsB] ?? 200;
        callsB += 1;
        return new Response(status === 200 ? "{}" : "gateway unavailable", { status });
      }) as unknown as typeof globalThis.fetch;
      const resB = await llmFetch(provider, { label: "retry-b", model: "gpt-4o-mini", body: {}, timeoutMs: 10_000 });
      assert.equal(resB.status, 200);
      assert.equal(callsB, 3);

      // 3. Non-retryable 400 / 401 / 403 throw immediately with provider error detail and zero retries.
      for (const status of [400, 401, 403]) {
        let calls = 0;
        globalThis.fetch = (async () => {
          calls += 1;
          return new Response(JSON.stringify({ error: { message: `fatal ${status}` } }), { status });
        }) as unknown as typeof globalThis.fetch;
        await assert.rejects(
          () => llmFetch(provider, { label: "no-retry", model: "gpt-4o-mini", body: {}, timeoutMs: 10_000 }),
          new RegExp(`no-retry: gpt-4o-mini responded ${status} — fatal ${status}`),
        );
        assert.equal(calls, 1, `status ${status} must not be retried`);
      }

      // 4. AbortSignal cancel stops immediately without retrying.
      let abortCalls = 0;
      const controller = new AbortController();
      controller.abort(Object.assign(new Error("caller cancelled"), { name: "AbortError" }));
      globalThis.fetch = (async (_url: unknown, init?: { signal?: AbortSignal }) => {
        abortCalls += 1;
        if (init?.signal?.aborted) {
          throw init.signal.reason ?? Object.assign(new Error("aborted"), { name: "AbortError" });
        }
        return new Response("{}", { status: 200 });
      }) as unknown as typeof globalThis.fetch;
      await assert.rejects(
        () => llmFetch(provider, { label: "abort-test", model: "gpt-4o-mini", body: {}, timeoutMs: 10_000, signal: controller.signal }),
        /caller cancelled|aborted/,
      );
      assert.equal(abortCalls, 1, "aborted request must not retry");
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("completeJson parses content and usage and surfaces HTTP/JSON errors", async () => {
    const provider = { apiKey: "sk-1", baseUrl: "https://api.openai.com/v1", openRouter: false };
    const realFetch = globalThis.fetch;
    let capturedBody = "";

    try {
      globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
        capturedBody = init?.body ?? "";
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: '{"ok":true}' } }],
            usage: { prompt_tokens: 42, completion_tokens: 13 },
          }),
          { status: 200 },
        );
      }) as unknown as typeof globalThis.fetch;

      const ok = await completeJson(provider, {
        label: "judge",
        model: "gpt-4o-mini",
        prompt: "Return JSON",
        timeoutMs: 5_000,
      });
      assert.equal(ok.reply, '{"ok":true}');
      assert.deepEqual(ok.usage, { input: 42, output: 13 });
      const parsedReq = JSON.parse(capturedBody) as { response_format?: { type?: string }; temperature?: number };
      assert.equal(parsedReq.response_format?.type, "json_object");
      assert.equal(parsedReq.temperature, 0);

      // Empty choices and absent usage degrade cleanly.
      globalThis.fetch = (async () => new Response(JSON.stringify({}), { status: 200 })) as unknown as typeof globalThis.fetch;
      const empty = await completeJson(provider, { label: "judge", model: "gpt-4o-mini", prompt: "x", timeoutMs: 5_000 });
      assert.equal(empty.reply, "");
      assert.equal(empty.usage, undefined);

      // Provider HTTP error propagates.
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ error: { message: "bad request" } }), { status: 400 })) as unknown as typeof globalThis.fetch;
      await assert.rejects(
        () => completeJson(provider, { label: "judge", model: "gpt-4o-mini", prompt: "x", timeoutMs: 5_000 }),
        /judge: gpt-4o-mini responded 400 — bad request/,
      );
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe("embedding provider resolution", () => {
  it("auto-enables OpenAI embeddings when OPENAI_API_KEY or TROVE_EMBEDDING_API_KEY is set and rejects unknown providers", async () => {
    withEnv(CLEAR, () => {
      assert.equal(createEmbeddingProviderFromEnv(), null);
    });

    withEnv({ ...CLEAR, OPENAI_API_KEY: "sk-1" }, () => {
      const provider = createEmbeddingProviderFromEnv();
      assert.ok(provider);
      assert.equal(provider.model, DEFAULT_EMBEDDING_MODEL);
      assert.equal(provider.dimensions, EMBEDDING_DIMENSIONS);
    });

    withEnv({ ...CLEAR, OPENAI_API_KEY: "sk-1", TROVE_EMBEDDING_PROVIDER: "none" }, () => {
      assert.equal(createEmbeddingProviderFromEnv(), null);
    });

    withEnv({ ...CLEAR, OPENAI_API_KEY: "sk-1", TROVE_EMBEDDING_API_KEY: "sk-embed", TROVE_EMBEDDING_PROVIDER: "cohere" }, () => {
      assert.equal(createEmbeddingProviderFromEnv(), null);
    });

    withEnv({ ...CLEAR, TROVE_EMBEDDING_PROVIDER: "fake" }, () => {
      const provider = createEmbeddingProviderFromEnv();
      assert.equal(provider?.model, "fake");
      assert.equal(provider?.dimensions, EMBEDDING_DIMENSIONS);
    });

    // Dedicated embedding key & base URL override OpenAI LLM gateway settings.
    const seen: Array<{ url: string; auth: string | undefined }> = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: unknown, init?: { headers?: Record<string, string> }) => {
      seen.push({ url: String(url), auth: init?.headers?.authorization });
      return new Response(
        JSON.stringify({ data: [{ index: 0, embedding: Array.from({ length: EMBEDDING_DIMENSIONS }, () => 0.1) }] }),
        { status: 200 },
      );
    }) as unknown as typeof globalThis.fetch;
    try {
      const explicitBase = withEnv({
        ...CLEAR,
        OPENAI_API_KEY: "sk-deepseek",
        OPENAI_BASE_URL: "https://api.deepseek.com/v1",
        TROVE_EMBEDDING_API_KEY: "sk-embed",
        TROVE_EMBEDDING_BASE_URL: "https://embed.example/v1/",
      }, () => createEmbeddingProviderFromEnv());
      assert.ok(explicitBase);
      await explicitBase.embed(["hello world"]);

      // Dedicated TROVE_EMBEDDING_API_KEY without TROVE_EMBEDDING_BASE_URL defaults
      // to OpenAI rather than leaking the key to a custom LLM OPENAI_BASE_URL.
      const dedicatedDefaultBase = withEnv({
        ...CLEAR,
        OPENAI_API_KEY: "sk-deepseek",
        OPENAI_BASE_URL: "https://api.deepseek.com/v1",
        TROVE_EMBEDDING_API_KEY: "sk-openai-embed",
      }, () => createEmbeddingProviderFromEnv());
      assert.ok(dedicatedDefaultBase);
      await dedicatedDefaultBase.embed(["dedicated key"]);

      // TROVE_EMBEDDING_API_KEY set alone (no OPENAI_API_KEY or OPENAI_BASE_URL) uses https://api.openai.com/v1.
      const standaloneKey = withEnv({
        ...CLEAR,
        TROVE_EMBEDDING_API_KEY: "sk-embed-alone",
      }, () => createEmbeddingProviderFromEnv());
      assert.ok(standaloneKey);
      await standaloneKey.embed(["standalone key"]);

      // Falling back to OPENAI_API_KEY still inherits OPENAI_BASE_URL.
      const inheritedBase = withEnv({
        ...CLEAR,
        OPENAI_API_KEY: "sk-gateway",
        OPENAI_BASE_URL: "https://gateway.example/v1/",
      }, () => createEmbeddingProviderFromEnv());
      assert.ok(inheritedBase);
      await inheritedBase.embed(["inherited gateway"]);
    } finally {
      globalThis.fetch = realFetch;
    }

    assert.equal(seen.length, 4);
    assert.equal(seen[0]?.url, "https://embed.example/v1/embeddings");
    assert.equal(seen[0]?.auth, "Bearer sk-embed");
    assert.equal(seen[1]?.url, "https://api.openai.com/v1/embeddings");
    assert.equal(seen[1]?.auth, "Bearer sk-openai-embed");
    assert.equal(seen[2]?.url, "https://api.openai.com/v1/embeddings");
    assert.equal(seen[2]?.auth, "Bearer sk-embed-alone");
    assert.equal(seen[3]?.url, "https://gateway.example/v1/embeddings");
    assert.equal(seen[3]?.auth, "Bearer sk-gateway");
  });

  it("OpenAiEmbeddingProvider caches repeated queries, retries 429/500/TypeError, rejects 400 immediately, and validates dimensions/lengths/inputs", async () => {
    const unitVec = (v: number): number[] => Array.from({ length: EMBEDDING_DIMENSIONS }, () => v);
    const realFetch = globalThis.fetch;

    try {
      // 1. Query LRU cache hit: repeated query invokes fetch only once.
      let cacheCalls = 0;
      globalThis.fetch = (async () => {
        cacheCalls += 1;
        return new Response(
          JSON.stringify({ data: [{ index: 0, embedding: unitVec(0.25) }], usage: { prompt_tokens: 4 } }),
          { status: 200 },
        );
      }) as unknown as typeof globalThis.fetch;
      const cachedProvider = withEnv({ ...CLEAR, TROVE_EMBEDDING_API_KEY: "sk-cache" }, () => createEmbeddingProviderFromEnv())!;
      const first = await cachedProvider.embed(["  cached   query  "]);
      const second = await cachedProvider.embed(["cached query"]);
      assert.equal(cacheCalls, 1, "repeated normalized query must hit the LRU cache");
      assert.deepEqual(second, first);

      // 2. Empty input rejected before calling fetch.
      let emptyCalls = 0;
      globalThis.fetch = (async () => {
        emptyCalls += 1;
        return new Response("{}", { status: 200 });
      }) as unknown as typeof globalThis.fetch;
      await assert.rejects(() => cachedProvider.embed(["   "]), /Embedding input cannot be empty/);
      assert.equal(emptyCalls, 0);

      // 3. Retries on 429 -> 500 -> 200.
      const statuses = [429, 500, 200];
      let statusCalls = 0;
      globalThis.fetch = (async () => {
        const status = statuses[statusCalls] ?? 200;
        statusCalls += 1;
        if (status !== 200) return new Response(`err ${status}`, { status });
        return new Response(JSON.stringify({ data: [{ index: 0, embedding: unitVec(0.5) }] }), { status: 200 });
      }) as unknown as typeof globalThis.fetch;
      const retryProvider = withEnv({ ...CLEAR, TROVE_EMBEDDING_API_KEY: "sk-retry" }, () => createEmbeddingProviderFromEnv())!;
      const retried = await retryProvider.embed(["retry 429 and 500"]);
      assert.equal(statusCalls, 3);
      assert.equal(retried[0]?.[0], 0.5);

      // 4. Retries on transient TypeError -> 200.
      let typeErrCalls = 0;
      globalThis.fetch = (async () => {
        typeErrCalls += 1;
        if (typeErrCalls === 1) throw new TypeError("fetch failed");
        return new Response(JSON.stringify({ data: [{ index: 0, embedding: unitVec(0.75) }] }), { status: 200 });
      }) as unknown as typeof globalThis.fetch;
      const afterTypeErr = await retryProvider.embed(["transient type error"]);
      assert.equal(typeErrCalls, 2);
      assert.equal(afterTypeErr[0]?.[0], 0.75);

      // 5. Fails immediately without retry on 400.
      let badReqCalls = 0;
      globalThis.fetch = (async () => {
        badReqCalls += 1;
        return new Response("invalid input", { status: 400 });
      }) as unknown as typeof globalThis.fetch;
      await assert.rejects(() => retryProvider.embed(["bad request"]), /failed with 400/);
      assert.equal(badReqCalls, 1, "400 must fail immediately without retry");

      // 6. Response length mismatch error.
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ data: [{ index: 0, embedding: unitVec(0.1) }] }), { status: 200 })) as unknown as typeof globalThis.fetch;
      await assert.rejects(
        () => retryProvider.embed(["one", "two"]),
        /Embedding response length mismatch: expected 2, got 1/,
      );

      // 7. Dimension mismatch error.
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ data: [{ index: 0, embedding: [0.1, 0.2, 0.3] }] }), { status: 200 })) as unknown as typeof globalThis.fetch;
      await assert.rejects(
        () => retryProvider.embed(["wrong dims"]),
        new RegExp(`Embedding dimension mismatch: expected ${EMBEDDING_DIMENSIONS}, got 3`),
      );
    } finally {
      globalThis.fetch = realFetch;
    }

    // 8. vectorLiteral formatting and non-finite rejection.
    assert.equal(vectorLiteral([0.5, -1, 0]), "[0.5,-1,0]");
    assert.throws(() => vectorLiteral([0.5, Number.NaN]), /non-finite/);
    assert.throws(() => vectorLiteral([Number.POSITIVE_INFINITY]), /non-finite/);
    assert.throws(() => vectorLiteral([Number.NEGATIVE_INFINITY]), /non-finite/);
  });
});
