import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it } from "node:test";
import { createApp } from "../src/server.js";
import { InMemoryGraphStore } from "../src/store.js";
import { withEnv } from "./helpers.js";

const AGENTS = ["Support bot", "Billing copilot", "Sales assistant"];
const RULE = {
  before: "Annual plans have a 30-day refund window.",
  after: "Annual plans renewed on or after December 1 have a 14-day refund window. Earlier renewals keep 30 days.",
};

type Note = { node: { id: string; summary: string; revisionId: string } };
type Lookup = { atoms: Note[]; receiptId: string };

it("one correction reaches every agent's next lookup and keeps the old version", async (t) => {
  const editor = randomUUID();
  const readers = AGENTS.map(() => randomUUID());
  const tokens = [`${editor}|editor|graph:read,graph:write`, ...readers.map((token, i) => `${token}|agent-${i}|graph:read`)];

  await withEnv({ TROVE_SERVICE_TOKENS: tokens.join(";") }, async () => {
    const app = createApp({ driver: "memory", store: new InMemoryGraphStore({ embeddings: null }) });
    async function send<T>(token: string, path: string, body?: object): Promise<T> {
      const response = await app.request("/v1/" + path, {
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
      });
      assert.ok(response.ok, `${path} returned ${response.status}`);
      return (await response.json()) as T;
    }
    const save = (summary: string) => send<Note>(editor, "remember", { title: "Annual refund window", summary });
    const lookups = () => Promise.all(readers.map((token) =>
      send<Lookup>(token, "recall", { query: "What is the annual refund window?", bodies: true })));

    const first = await save(RULE.before);
    const earlier = await lookups();
    for (const { atoms } of earlier) assert.deepEqual(atoms.map(({ node }) => node.summary), [RULE.before]);

    t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 1000 });
    const corrected = await save(RULE.after);
    assert.equal(corrected.node.id, first.node.id);
    for (const { atoms } of await lookups()) assert.deepEqual(atoms.map(({ node }) => node.summary), [RULE.after]);

    // Each agent's earlier receipt still points at the version it saw.
    for (const [i, { receiptId }] of earlier.entries()) {
      const { receipt, revisedSince } = await send<{
        receipt: { asOf: string }; revisedSince: { thenRevisionId: string; nowRevisionId: string }[];
      }>(readers[i]!, "receipts/" + receiptId);
      assert.deepEqual(revisedSince.map((r) => [r.thenRevisionId, r.nowRevisionId]), [[first.node.revisionId, corrected.node.revisionId]]);
      const past = await send<Note>(readers[i]!, "read", { nodeId: first.node.id, asOf: receipt.asOf });
      assert.equal(past.node.summary, RULE.before);
    }
  });
});
