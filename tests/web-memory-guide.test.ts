import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it } from "node:test";
import { createApp } from "../src/server.js";
import { InMemoryGraphStore } from "../src/store.js";
import { operations, updatePolicy } from "../web/src/content/memoryApi.js";
import { POLICY } from "../web/src/content/policy.js";
import { withEnv } from "./helpers.js";

it("the public API guide retrieves a policy receipt and its earlier revision", async (t) => {
  const token = randomUUID();
  const [ingest, remember, recall, receipt, read] = operations;
  const [original, updated] = POLICY;
  type Note = { node: { id: string; summary: string; revisionId: string } };

  await withEnv({ TROVE_SERVICE_TOKENS: `${token}|guide|graph:read,graph:write` }, async () => {
    const app = createApp({ driver: "memory", store: new InMemoryGraphStore({ embeddings: null }) });
    // Extract the actual request from the displayed curl snippet without running a shell.
    async function send<T>(command: string): Promise<T> {
      const path = /"https:\/\/mytrove\.in(\/v1\/[^"]+)"/.exec(command)?.[1];
      assert.ok(path);
      assert.ok(command.includes('Authorization: Bearer $TROVE_API_KEY'));
      const body = /-d '([^']+)'/.exec(command)?.[1] ?? /<<JSON\n([\s\S]+)\nJSON$/.exec(command)?.[1];
      const response = await app.request(path, {
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        ...(body ? { method: "POST", body } : {}),
      });
      assert.equal(response.status, path === "/v1/ingest" || path === "/v1/remember" ? 201 : 200, path);
      return (await response.json()) as T;
    }

    await send(ingest.command);
    const saved = await send<Note>(remember.command);
    const lookup = await send<{ receiptId: string; atoms: Note[] }>(recall.command);
    assert.ok(lookup.receiptId);
    assert.equal(lookup.atoms[0]?.node.summary, original.quote);

    // Ensure the edit follows the receipt even on a fast in-memory store.
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 1000 });
    const updates = updatePolicy.split(" &&\n");
    assert.equal(updates.length, 2);
    await send(updates[0]!);
    const edited = await send<Note>(updates[1]!);
    assert.equal(edited.node.summary, updated.quote);
    assert.equal(edited.node.id, saved.node.id);
    assert.notEqual(edited.node.revisionId, saved.node.revisionId);

    const history = await send<{
      receipt: { asOf: string };
      revisedSince: { nodeId: string; thenRevisionId: string; nowRevisionId: string }[];
    }>(receipt.command.replace("${RECEIPT_ID}", lookup.receiptId));
    const [change] = history.revisedSince;
    assert.ok(change);
    assert.equal(change.nodeId, saved.node.id);
    assert.equal(change.thenRevisionId, saved.node.revisionId);
    assert.equal(change.nowRevisionId, edited.node.revisionId);

    const past = await send<Note>(read.command.replace("${NODE_ID}", change.nodeId).replace("${AS_OF}", history.receipt.asOf));
    assert.equal(past.node.revisionId, change.thenRevisionId);
    assert.equal(past.node.summary, original.quote);
  });
});

it("two agents retrieve the same terms and source with a policy filter", async () => {
  const [writer, support, billing] = [randomUUID(), randomUUID(), randomUUID()] as const;
  const tokens = [`${writer}|editor|graph:read,graph:write`, `${support}|support|graph:read`, `${billing}|billing|graph:read`];
  type Note = { node: { id: string; summary: string; revisionId: string } };
  type Lookup = { atoms: Note[]; sources: Record<string, { title: string }>; receiptId: string };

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

    for (const { title, quote } of POLICY) {
      const metadata = { policy: title };
      await send(writer, "ingest", { kind: "paste", title, contentText: quote, metadata });
      await send(writer, "remember", {
        title: "Annual refund window - " + title, summary: quote, evidence: [{ quote }], metadata,
      });
    }

    // The app selects the policy group. The question alone can retrieve both windows.
    const question = { query: "What is the annual refund window?", bodies: true };
    const unfiltered = await send<Lookup>(support, "recall", question);
    assert.deepEqual(unfiltered.atoms.map(({ node }) => node.summary).sort(), POLICY.map((p) => p.quote).sort());
    for (const { title, quote } of POLICY) {
      for (const token of [support, billing]) {
        const lookup = await send<Lookup>(token, "recall", { ...question, metadata: { policy: title } });
        assert.deepEqual(lookup.atoms.map(({ node }) => node.summary), [quote]);
        assert.deepEqual(Object.values(lookup.sources).map((source) => source.title), [title]);
        const { node } = lookup.atoms[0]!;
        const { receipt } = await send<{ receipt: { revisionIds: Record<string, string> } }>(token, "receipts/" + lookup.receiptId);
        assert.ok(node.revisionId);
        assert.equal(receipt.revisionIds[node.id], node.revisionId);
      }
    }
  });
});
