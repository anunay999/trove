import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it } from "node:test";
import { createApp } from "../src/server.js";
import { InMemoryGraphStore } from "../src/store.js";
import { MOMENTS } from "../web/src/content/useCases.js";
import { withEnv } from "./helpers.js";

// One example behind each homepage tile. The hero questions share a workspace with them.
const EXAMPLES = {
  coding: { ask: "Why does reporting use plain SQL?", answer: "The ORM made reports too slow, so reporting uses plain SQL.", note: "Reporting decision" },
  onCall: { ask: "Have we seen POOL_TIMEOUT before?", answer: "Yes, POOL_TIMEOUT on February 11. The nightly export held every connection. We moved it to the replica.", note: "February 11 incident" },
  support: { ask: "Can a customer pause their plan?", answer: "Customers can pause a plan once a year, for up to 60 days.", note: "Plan pause policy" },
  analytics: { ask: "What counts as an active customer?", answer: "An active customer pays and signed in within the last 30 days.", note: "Active customer definition" },
  sales: { ask: "What did we promise Acme?", answer: "Acme keeps current pricing through June, with a review every quarter.", note: "Acme renewal call" },
  product: { ask: "How does Priya like her report?", answer: "Priya wants her report on one page, in euros, every Monday.", note: "Priya's report preferences" },
};

type Note = { node: { id: string; summary: string; revisionId: string } };
type Lookup = { atoms: Note[]; sources: Record<string, { title: string }>; receiptId: string };
type Send = <T>(path: string, body?: object) => Promise<T>;

async function withApi(run: (send: Send) => Promise<void>) {
  const token = randomUUID();
  await withEnv({ TROVE_SERVICE_TOKENS: `${token}|agent|graph:read,graph:write` }, async () => {
    const app = createApp({ driver: "memory", store: new InMemoryGraphStore({ embeddings: null }) });
    await run(async <T>(path: string, body?: object) => {
      const response = await app.request("/v1/" + path, {
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
      });
      assert.ok(response.ok, `${path} returned ${response.status}`);
      return (await response.json()) as T;
    });
  });
}

it("each homepage question finds its own sourced note when every example shares one workspace", () => withApi(async (send) => {
  const saved = [...MOMENTS, ...Object.values(EXAMPLES)];
  for (const { note, answer } of saved) {
    await send("ingest", { kind: "paste", title: note, contentText: answer });
    await send("remember", { title: note, summary: answer, evidence: [{ quote: answer }] });
  }
  for (const { ask, answer, note } of saved) {
    const { atoms, sources } = await send<Lookup>("recall", { query: ask, bodies: true });
    assert.equal(atoms[0]?.node.summary, answer, ask);
    assert.ok(Object.values(sources).some((source) => source.title === note), `${ask} has no source`);
  }
}));

it("the on-call example is found by its exact error text", () => withApi(async (send) => {
  const { note, answer } = EXAMPLES.onCall;
  await send("remember", { title: note, summary: answer });
  assert.ok(JSON.stringify(await send("grep", { pattern: "POOL_TIMEOUT" })).includes(note));
}));

it("the product example returns one user's notes when a lookup filters by user", () => withApi(async (send) => {
  const { note, ask, answer } = EXAMPLES.product;
  await send("remember", { title: note, summary: answer, metadata: { user: "priya" } });
  await send("remember", { title: "Sam's report preferences", summary: "Sam wants reports in dollars.", metadata: { user: "sam" } });
  const { atoms } = await send<Lookup>("recall", { query: ask, bodies: true, metadata: { user: "priya" } });
  assert.deepEqual(atoms.map(({ node }) => node.summary), [answer]);
}));

it("the audit example recovers the version an agent was given before the change", (t) => withApi(async (send) => {
  const { note: title, ask, answer } = EXAMPLES.support;
  const before = "A customer can pause their plan for up to 90 days.";
  const saved = await send<Note>("remember", { title, summary: before });
  const { receiptId } = await send<Lookup>("recall", { query: ask });
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 1000 });
  await send("remember", { title, summary: answer });

  const { receipt, revisedSince } = await send<{ receipt: { asOf: string }; revisedSince: { thenRevisionId: string }[] }>("receipts/" + receiptId);
  assert.deepEqual(revisedSince.map((r) => r.thenRevisionId), [saved.node.revisionId]);
  assert.equal((await send<Note>("read", { nodeId: saved.node.id, asOf: receipt.asOf })).node.summary, before);
}));
