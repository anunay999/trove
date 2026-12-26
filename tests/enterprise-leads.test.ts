import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { LIFECYCLE_EVENTS, Lifecycle } from "../src/lifecycle.js";
import { createApp } from "../src/server.js";
import { InMemoryGraphStore } from "../src/store.js";

const LEAD = { email: "Dana@Example.com", company: "Example Co", message: "Shared memory for <!channel> 40 people\nPrévu en mars" };

function setup(options: { loops?: boolean; loopsStatus?: number } = {}) {
  const calls: { url: string; headers: Record<string, string>; body: Record<string, any> }[] = [];
  const lifecycle = new Lifecycle(
    {
      loops: options.loops === false ? null : {
        apiKey: "key",
        baseUrl: "https://app.loops.so/api/v1",
        transactionalIds: { waitlistApproved: null, welcome: null, planUpgraded: null, weeklyDigest: null },
      },
      slackWebhookUrl: "https://hooks.slack.test/x",
    },
    (async (url: string, init: RequestInit) => {
      calls.push({ url: String(url), headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) });
      new Headers(init.headers); // Throws on a header value fetch would refuse.
      return new Response("{}", { status: String(url).includes("loops") ? options.loopsStatus ?? 200 : 200 });
    }) as typeof fetch,
    () => {},
    { maxRetries: 0 },
  );
  const app = createApp({ store: new InMemoryGraphStore({ embeddings: null }), driver: "memory", billingStore: null, lifecycle });
  const send = (body: object) => app.request("/v1/leads", {
    method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.20" }, body: JSON.stringify(body),
  });
  return { calls, send };
}

describe("Enterprise enquiries", () => {
  it("saves the enquiry on a Loops contact and tells the operator", async () => {
    const { calls, send } = setup();
    assert.equal((await send(LEAD)).status, 200);
    const { body } = calls.find((call) => call.url.endsWith("/events/send"))!;
    assert.equal(body.eventName, LIFECYCLE_EVENTS.enterpriseLead);
    assert.equal(body.email, "dana@example.com");
    assert.deepEqual([body.enterpriseLead, body.company, body.leadMessage], [true, LEAD.company, LEAD.message]);
    assert.deepEqual(body.eventProperties, { company: LEAD.company, message: LEAD.message });
    const slack = calls.find((call) => call.url.startsWith("https://hooks.slack.test"))!;
    assert.match(slack.body.text, /dana@example\.com, Example Co/);
    assert.ok(!slack.body.text.includes("<!channel>"));
  });

  it("reports an error when Loops did not record it", async () => {
    assert.equal((await setup({ loopsStatus: 400 }).send(LEAD)).status, 502);
  });

  it("rejects an incomplete enquiry without sending anything", async () => {
    const { calls, send } = setup();
    for (const bad of [{ ...LEAD, email: "dana" }, { ...LEAD, company: " " }, { email: LEAD.email }]) {
      assert.equal((await send(bad)).status, 400);
    }
    assert.equal(calls.length, 0);
  });

  it("limits repeated submissions from one address", async () => {
    const { send } = setup();
    const statuses = [];
    for (let i = 0; i < 6; i++) statuses.push((await send(LEAD)).status);
    assert.deepEqual(statuses, [200, 200, 200, 200, 200, 429]);
  });

  it("is off when Loops is not configured", async () => {
    assert.equal((await setup({ loops: false }).send(LEAD)).status, 404);
  });
});
