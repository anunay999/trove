import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { defaultUtilityModel, llmFetch, resolveLlmProvider } from "../src/llmProvider.js";
import {
  createEmbeddingProviderFromEnv,
  DEFAULT_EMBEDDING_MODEL,
  EMBEDDING_DIMENSIONS,
} from "../src/embeddings.js";

/**
 * One resolver, three callers. Chat, reranking and the reconcile judge each had
 * their own copy of this question and gave three different answers, which is how
 * two callers ended up unconfigurable on a deployment whose LLM key is an
 * OpenRouter one. These pin the single answer.
 */

function withEnv<T>(vars: Record<string, string | undefined>, run: () => T): T {
  const saved = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(vars)) {
    saved.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return run();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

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

  it("falls back to TROVE_CHAT_MODEL for custom OpenAI-compatible gateways, keeping gpt-4o-mini on standard OpenAI", () => {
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
        defaultUtilityModel({ apiKey: "or-1", baseUrl: "https://openrouter.ai/api/v1", openRouter: true }),
        "openai/gpt-4o-mini",
      );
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
});

describe("embedding provider resolution", () => {
  it("auto-enables OpenAI embeddings when OPENAI_API_KEY or TROVE_EMBEDDING_API_KEY is set", async () => {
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

    assert.equal(seen.length, 3);
    assert.equal(seen[0]?.url, "https://embed.example/v1/embeddings");
    assert.equal(seen[0]?.auth, "Bearer sk-embed");
    assert.equal(seen[1]?.url, "https://api.openai.com/v1/embeddings");
    assert.equal(seen[1]?.auth, "Bearer sk-openai-embed");
    assert.equal(seen[2]?.url, "https://gateway.example/v1/embeddings");
    assert.equal(seen[2]?.auth, "Bearer sk-gateway");
  });
});
