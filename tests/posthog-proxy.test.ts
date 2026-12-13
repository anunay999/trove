import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { createPostHogProxyHandler, resolvePostHogUpstream } from "../src/routes/posthogProxy.js";

describe("PostHog reverse proxy (/pulse)", () => {
  it("routes /static and /array to us-assets and everything else to us.i", () => {
    assert.equal(
      resolvePostHogUpstream("/pulse/static/1.458.8/exception-autocapture.js", ""),
      "https://us-assets.i.posthog.com/static/1.458.8/exception-autocapture.js",
    );
    assert.equal(
      resolvePostHogUpstream("/pulse/array/phc_abc/config", "?v=1"),
      "https://us-assets.i.posthog.com/array/phc_abc/config?v=1",
    );
    assert.equal(
      resolvePostHogUpstream("/pulse/i/v0/e/", "?ip=0"),
      "https://us.i.posthog.com/i/v0/e/?ip=0",
    );
    assert.equal(
      resolvePostHogUpstream("/pulse/i/v1/logs", "?token=phc_abc"),
      "https://us.i.posthog.com/i/v1/logs?token=phc_abc",
    );
    assert.equal(resolvePostHogUpstream("/pulse/../etc/passwd", ""), null);
    assert.equal(resolvePostHogUpstream("/other/e/", ""), null);
  });

  it("strips cookies and authorization headers while forwarding body, query, and content-type", async () => {
    let seenUrl = "";
    let seenHeaders: Headers | null = null;
    let seenBody = "";
    const fakeFetch: typeof fetch = async (input, init) => {
      seenUrl = String(input);
      seenHeaders = new Headers(init?.headers);
      seenBody = init?.body ? new TextDecoder().decode(init.body as ArrayBuffer) : "";
      return new Response(JSON.stringify({ status: 1 }), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "content-encoding": "gzip",
          "set-cookie": "upstream=bad",
        },
      });
    };

    const app = new Hono();
    app.all("/pulse/*", createPostHogProxyHandler(fakeFetch));

    const res = await app.request("https://app.mytrove.in/pulse/i/v1/logs?token=phc_test", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: "__session=clerk_secret",
        authorization: "Bearer clerk_jwt",
        "x-forwarded-for": "203.0.113.5",
      },
      body: JSON.stringify({ resourceLogs: [] }),
    });

    assert.equal(res.status, 200);
    assert.equal(seenUrl, "https://us.i.posthog.com/i/v1/logs?token=phc_test");
    assert.equal(seenHeaders!.get("cookie"), null);
    assert.equal(seenHeaders!.get("authorization"), null);
    assert.equal(seenHeaders!.get("content-type"), "application/json");
    assert.equal(seenHeaders!.get("x-forwarded-for"), "203.0.113.5");
    assert.equal(seenBody, JSON.stringify({ resourceLogs: [] }));
    assert.equal(res.headers.get("content-encoding"), null);
    assert.equal(res.headers.get("set-cookie"), null);
    assert.deepEqual(await res.json(), { status: 1 });
  });

  it("rewrites /i/v0/e/ to /e/ in PostHog remote config and flags responses", async () => {
    const fakeFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ analytics: { endpoint: "/i/v0/e/" }, flags: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });

    const app = new Hono();
    app.all("/pulse/*", createPostHogProxyHandler(fakeFetch));

    const res = await app.request("https://app.mytrove.in/pulse/array/phc_test/config");
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { analytics: { endpoint: "/e/" }, flags: {} });
  });

  it("rejects unsupported methods with 405", async () => {
    const app = new Hono();
    app.all("/pulse/*", createPostHogProxyHandler());
    const res = await app.request("https://app.mytrove.in/pulse/e/", { method: "DELETE" });
    assert.equal(res.status, 405);
  });
});
