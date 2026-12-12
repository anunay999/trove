import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/client";
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import type { AuthContext } from "../src/auth.js";
import { InMemoryGraduatedSkillStore } from "../src/graduatedSkills.js";
import { createTroveMcpServerWithPrimer } from "../src/mcpTools.js";
import { InMemoryReceiptStore } from "../src/receipts.js";
import { createApp } from "../src/server.js";
import { loadMcpSkillCatalog } from "../src/skills.js";
import { InMemoryGraphStore } from "../src/store.js";
import { InMemoryPolicyStore } from "../src/workspacePolicy.js";

function authFor(ownerId: string, actorId = `actor:${ownerId}`): AuthContext {
  return {
    actorId,
    mode: "token",
    scopes: ["graph:admin"],
    ownerId,
    superuser: false,
    interfaceId: "test",
    requestId: "req-test",
  };
}

function parseToolJson<T>(res: { content: Array<{ type: string; text?: string | undefined }> }): T {
  const first = res.content[0];
  assert.ok(first && first.type === "text" && typeof first.text === "string", "expected text tool result");
  return JSON.parse(first.text) as T;
}

describe("Wave 2 end-to-end integration (HTTP + MCP)", () => {
  let savedTokens: string | undefined;
  let savedClerkSecret: string | undefined;
  let savedClerkPub: string | undefined;

  beforeEach(() => {
    savedTokens = process.env.TROVE_SERVICE_TOKENS;
    savedClerkSecret = process.env.CLERK_SECRET_KEY;
    savedClerkPub = process.env.CLERK_PUBLISHABLE_KEY;
    delete process.env.TROVE_SERVICE_TOKENS;
    delete process.env.CLERK_SECRET_KEY;
    delete process.env.CLERK_PUBLISHABLE_KEY;
  });

  afterEach(() => {
    if (savedTokens === undefined) delete process.env.TROVE_SERVICE_TOKENS;
    else process.env.TROVE_SERVICE_TOKENS = savedTokens;
    if (savedClerkSecret === undefined) delete process.env.CLERK_SECRET_KEY;
    else process.env.CLERK_SECRET_KEY = savedClerkSecret;
    if (savedClerkPub === undefined) delete process.env.CLERK_PUBLISHABLE_KEY;
    else process.env.CLERK_PUBLISHABLE_KEY = savedClerkPub;
  });

  it("enforces Living Workspace Policy (nudge -> strict 422, primer kinds/rules, proposals, aliases) across HTTP and MCP", async () => {
    const store = new InMemoryGraphStore({ embeddings: null });
    const policyStore = new InMemoryPolicyStore();
    const receiptStore = new InMemoryReceiptStore();
    const graduatedSkillStore = new InMemoryGraduatedSkillStore();
    const ownerId = "owner-wave2-policy";
    const auth = authFor(ownerId);

    const app = createApp({
      store,
      driver: "memory",
      policyStore,
      receiptStore,
      graduatedSkillStore,
      authorizeRequest: async () => auth,
    });

    // 1. /v1/tools advertises report_outcome (core), configure_policy (curator), and remember kind/idempotencyKey docs.
    const toolsRes = await app.request("/v1/tools");
    assert.equal(toolsRes.status, 200);
    const toolsPayload = (await toolsRes.json()) as {
      tools: Array<{ name: string; tier: string; description: string }>;
    };
    const reportOutcomeMeta = toolsPayload.tools.find((t) => t.name === "report_outcome");
    const configurePolicyMeta = toolsPayload.tools.find((t) => t.name === "configure_policy");
    const rememberMeta = toolsPayload.tools.find((t) => t.name === "remember");
    const ingestMeta = toolsPayload.tools.find((t) => t.name === "ingest");
    assert.equal(reportOutcomeMeta?.tier, "core");
    assert.equal(configurePolicyMeta?.tier, "curator");
    assert.match(rememberMeta?.description ?? "", /kind/i);
    assert.match(rememberMeta?.description ?? "", /idempotencyKey/);
    assert.match(ingestMeta?.description ?? "", /idempotencyKey/);

    // 2. Default nudge mode allows uncited claims over HTTP.
    const nudgeRes = await app.request("/v1/remember", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: "Nudge mode baseline note",
        type: "claim",
        summary: "Uncited claims still succeed in default nudge mode.",
      }),
    });
    assert.equal(nudgeRes.status, 201);

    // Seed a pending policy proposal so orient/primer surfaces it and configure_policy can approve it.
    await policyStore.addProposals(ownerId, [
      {
        id: "prop-add-rule",
        kind: "add_rule",
        title: "Require ticket links on incidents",
        reason: "Observed repeated incident notes referencing ticket ids.",
        patch: { rules: ["Always cite the incident ticket id."] },
        evidenceCount: 3,
      },
    ]);

    // 3. Connect MCP client and configure strict policy via configure_policy tool.
    const mcpServer = await createTroveMcpServerWithPrimer(store, auth, {
      policyStore,
      receiptStore,
      graduatedSkillStore,
    });
    const client = new Client({ name: "wave2-policy-client", version: "0.1.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([mcpServer.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const configured = await client.request({
        method: "tools/call",
        params: {
          name: "configure_policy",
          arguments: {
            mode: "merge",
            policy: {
              enforcement: "strict",
              kinds: {
                adr: {
                  baseType: "decision",
                  defaultHub: "architecture",
                  predicate: "decided_for",
                  requireCitation: true,
                },
              },
              predicateAliases: {
                owns: "part_of",
              },
              anchors: ["architecture"],
              rules: ["Keep ADRs concise and linked to architecture."],
            },
          },
        },
      });
      assert.notEqual(configured.isError, true);
      const configuredJson = parseToolJson<{
        policy: { enforcement: string };
        resolved: { enforcement: string; kinds: Record<string, { baseType: string }> };
        proposals: Array<{ id: string }>;
      }>(configured);
      assert.equal(configuredJson.policy.enforcement, "strict");
      assert.equal(configuredJson.resolved.kinds.adr?.baseType, "decision");
      assert.equal(configuredJson.proposals.length, 1);

      // 4. Strict mode rejects uncited claims with HTTP 422 structured JSON.
      const strictHttpReject = await app.request("/v1/remember", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: "Uncited strict claim",
          type: "claim",
          summary: "Should fail 422 under strict policy without citation or inferred: true.",
        }),
      });
      assert.equal(strictHttpReject.status, 422);
      const rejectBody = (await strictHttpReject.json()) as {
        error: string;
        code: string;
        status: number;
        violations: Array<{ check: string; message: string; hint: string }>;
      };
      assert.equal(rejectBody.error, "POLICY_VIOLATION");
      assert.equal(rejectBody.status, 422);
      assert.ok(rejectBody.violations.some((v) => v.check === "uncited_claim"));

      // Strict mode also rejects unregistered kind with HTTP 422.
      const unknownKindRes = await app.request("/v1/remember", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: "Unknown kind note",
          kind: "unregistered-kind",
          inferred: true,
          summary: "Unknown kind rejected in strict mode.",
        }),
      });
      assert.equal(unknownKindRes.status, 422);
      const unknownKindBody = (await unknownKindRes.json()) as {
        violations: Array<{ check: string }>;
      };
      assert.ok(unknownKindBody.violations.some((v) => v.check === "unknown_kind"));

      // MCP remember in strict mode returns isError: true with structured POLICY_VIOLATION JSON.
      const strictMcpReject = await client.request({
        method: "tools/call",
        params: {
          name: "remember",
          arguments: {
            title: "Uncited MCP claim",
            type: "claim",
            summary: "Must fail under strict mode.",
          },
        },
      });
      assert.equal(strictMcpReject.isError, true);
      const mcpRejectBody = parseToolJson<{ code: string; violations: Array<{ check: string }> }>(strictMcpReject);
      assert.equal(mcpRejectBody.code, "POLICY_VIOLATION");
      assert.ok(mcpRejectBody.violations.some((v) => v.check === "uncited_claim"));

      // 5. Valid write with kind: "adr" + inferred: true aligns baseType -> decision, sets metadata.kind, hints defaultHub.
      const validAdrRes = await app.request("/v1/remember", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: "Use Postgres RLS for tenant isolation",
          kind: "adr",
          inferred: true,
          summary: "Every multi-tenant table enforces row-level security.",
        }),
      });
      assert.equal(validAdrRes.status, 201);
      const adrPayload = (await validAdrRes.json()) as {
        node: { id: string; type: string; metadata?: Record<string, unknown> };
        orphanWarning?: { message: string; suggestedHubs: Array<{ slug: string }> };
      };
      assert.equal(adrPayload.node.type, "decision");
      assert.equal(adrPayload.node.metadata?.kind, "adr");
      assert.equal(adrPayload.orphanWarning?.suggestedHubs[0]?.slug, "architecture");

      // 6. Predicate alias normalization over HTTP /v1/link ("owns" -> "part_of").
      const hubRes = await app.request("/v1/remember", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: "Architecture",
          type: "domain",
          summary: "Core architecture hub.",
        }),
      });
      assert.equal(hubRes.status, 201);
      const hubPayload = (await hubRes.json()) as { node: { id: string } };

      const linkRes = await app.request("/v1/link", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          fromNodeId: adrPayload.node.id,
          toNodeId: hubPayload.node.id,
          predicate: "owns",
        }),
      });
      assert.equal(linkRes.status, 201);
      const linkPayload = (await linkRes.json()) as { edge: { predicate: string } };
      assert.equal(linkPayload.edge.predicate, "part_of");

      // 7. MCP orient + trove://workspace-guide + fresh server instructions include active kinds, rules, and pending proposal.
      const orientRes = await client.request({ method: "tools/call", params: { name: "orient", arguments: {} } });
      const orientPayload = parseToolJson<{
        primer: string;
        enforcement?: string;
        registeredKinds?: string[];
        workspaceRules?: string[];
        pendingProposalCount?: number;
      }>(orientRes);
      assert.equal(orientPayload.enforcement, "strict");
      assert.ok(orientPayload.registeredKinds?.includes("adr"));
      assert.ok(orientPayload.workspaceRules?.some((r) => r.includes("Keep ADRs concise")));
      assert.equal(orientPayload.pendingProposalCount, 1);
      assert.match(orientPayload.primer, /adr/i);
      assert.match(orientPayload.primer, /Keep ADRs concise/);

      const guideResource = await client.request({
        method: "resources/read",
        params: { uri: "trove://workspace-guide" },
      });
      const guideText = guideResource.contents.map((c) => ("text" in c ? c.text : "")).join("\n");
      assert.match(guideText, /Keep ADRs concise/);

      // Approve the pending proposal via MCP configure_policy and confirm rule merged.
      const approveRes = await client.request({
        method: "tools/call",
        params: {
          name: "configure_policy",
          arguments: { approveProposalId: "prop-add-rule" },
        },
      });
      const approvePayload = parseToolJson<{
        policy: { rules?: string[] };
        proposals: unknown[];
        approvedProposal?: { id: string; status: string };
      }>(approveRes);
      assert.equal(approvePayload.approvedProposal?.id, "prop-add-rule");
      assert.equal(approvePayload.approvedProposal?.status, "approved");
      assert.equal(approvePayload.proposals.length, 0);
      assert.ok(approvePayload.policy.rules?.includes("Always cite the incident ticket id."));

      // Verify a fresh MCP session with primer receives the active rules in initialize instructions.
      const freshServer = await createTroveMcpServerWithPrimer(store, auth, { policyStore });
      const freshClient = new Client({ name: "wave2-primer-check", version: "0.1.0" });
      const [c2, s2] = InMemoryTransport.createLinkedPair();
      await Promise.all([freshServer.connect(s2), freshClient.connect(c2)]);
      try {
        const instructions = freshClient.getInstructions() ?? "";
        assert.match(instructions, /Keep ADRs concise/);
        assert.match(instructions, /adr/i);
      } finally {
        await Promise.all([freshClient.close(), freshServer.close()]);
      }
    } finally {
      await Promise.all([client.close(), mcpServer.close()]);
    }
  });

  it("supports idempotencyKey safe retries and metadata.kind persistence on HTTP and MCP", async () => {
    const store = new InMemoryGraphStore({ embeddings: null });
    const policyStore = new InMemoryPolicyStore();
    const receiptStore = new InMemoryReceiptStore();
    const ownerId = "owner-wave2-idem";
    const auth = authFor(ownerId);

    await policyStore.setPolicy(ownerId, {
      kinds: {
        runbook: { baseType: "pattern", defaultHub: "operations" },
      },
    });

    const app = createApp({
      store,
      driver: "memory",
      policyStore,
      receiptStore,
      authorizeRequest: async () => auth,
    });

    // 1. HTTP /v1/remember with idempotencyKey + kind returns identical result on retry without extra nodes.
    const body = JSON.stringify({
      title: "Postgres Failover Runbook",
      kind: "runbook",
      idempotencyKey: "http-remember-key-1",
      summary: "Promote read replica and verify pg_is_in_recovery() is false.",
      content: "Step 1: Verify replication lag.\nStep 2: Promote standby.",
    });
    const first = await app.request("/v1/remember", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
    assert.equal(first.status, 201);
    const firstJson = (await first.json()) as {
      action: string;
      node: { id: string; type: string; revisionId: string; metadata?: Record<string, unknown> };
    };
    assert.equal(firstJson.action, "created");
    assert.equal(firstJson.node.type, "pattern");
    assert.equal(firstJson.node.metadata?.kind, "runbook");

    const retry = await app.request("/v1/remember", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
    assert.equal(retry.status, 201);
    const retryJson = (await retry.json()) as typeof firstJson;
    assert.deepEqual(retryJson, firstJson);

    const persistedMeta = await policyStore.getNodeMetadata(firstJson.node.id);
    assert.equal(persistedMeta?.kind, "runbook");

    // 2. HTTP /v1/ingest with idempotencyKey returns cached source on retry.
    const ingestBody = JSON.stringify({
      kind: "agent_note",
      title: "Incident 42 Transcript",
      contentText: "Failover completed in 18 seconds with zero dropped writes.",
      idempotencyKey: "http-ingest-key-1",
    });
    const ingest1 = await app.request("/v1/ingest", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: ingestBody,
    });
    assert.equal(ingest1.status, 201);
    const ingest1Json = (await ingest1.json()) as { source: { id: string } };

    const ingest2 = await app.request("/v1/ingest", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: ingestBody,
    });
    assert.equal(ingest2.status, 201);
    const ingest2Json = (await ingest2.json()) as { source: { id: string } };
    assert.equal(ingest2Json.source.id, ingest1Json.source.id);

    const allSources = await store.sources({ limit: 20 });
    assert.equal(allSources.filter((s) => s.title === "Incident 42 Transcript").length, 1);

    // 3. MCP remember with idempotencyKey returns cached result on retry.
    const mcpServer = await createTroveMcpServerWithPrimer(store, auth, { policyStore, receiptStore });
    const client = new Client({ name: "wave2-idem-client", version: "0.1.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([mcpServer.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const mcpFirst = await client.request({
        method: "tools/call",
        params: {
          name: "remember",
          arguments: {
            title: "Cache Warmup Runbook",
            kind: "runbook",
            idempotencyKey: "mcp-remember-key-1",
            summary: "Preload hot tenant keys before shifting traffic.",
          },
        },
      });
      const mcpFirstJson = parseToolJson<{
        action: string;
        node: { id: string; metadata?: Record<string, unknown> };
      }>(mcpFirst);
      assert.equal(mcpFirstJson.node.metadata?.kind, "runbook");

      const mcpRetry = await client.request({
        method: "tools/call",
        params: {
          name: "remember",
          arguments: {
            title: "Cache Warmup Runbook",
            kind: "runbook",
            idempotencyKey: "mcp-remember-key-1",
            summary: "Preload hot tenant keys before shifting traffic.",
          },
        },
      });
      const mcpRetryJson = parseToolJson<typeof mcpFirstJson>(mcpRetry);
      assert.deepEqual(mcpRetryJson, mcpFirstJson);
    } finally {
      await Promise.all([client.close(), mcpServer.close()]);
    }
  });

  it("stamps recall receipts, serves Then-vs-Now causal replay, and boosts recall ranking via report_outcome", async () => {
    const store = new InMemoryGraphStore({ embeddings: null });
    const policyStore = new InMemoryPolicyStore();
    const receiptStore = new InMemoryReceiptStore();
    const ownerId = "owner-wave2-receipts";
    const auth = authFor(ownerId);

    const app = createApp({
      store,
      driver: "memory",
      policyStore,
      receiptStore,
      authorizeRequest: async () => auth,
    });

    // Seed two competing notes with symmetric lexical relevance for the same query.
    const noteARes = await app.request("/v1/remember", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: "Alpha billing retry backoff policy",
        type: "claim",
        summary: "Billing retry backoff policy alpha schedule uses linear retries.",
        content: "Billing retry backoff policy alpha schedule retries every 10 seconds.",
      }),
    });
    assert.equal(noteARes.status, 201);
    const noteA = ((await noteARes.json()) as { node: { id: string; slug: string } }).node;

    const noteBRes = await app.request("/v1/remember", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: "Bravo billing retry backoff policy",
        type: "claim",
        summary: "Billing retry backoff policy bravo schedule uses exponential jitter.",
        content: "Billing retry backoff policy bravo schedule retries with jitter.",
      }),
    });
    assert.equal(noteBRes.status, 201);
    const noteB = ((await noteBRes.json()) as { node: { id: string; slug: string } }).node;

    // 1. Recall over HTTP returns receiptId + replayUrl.
    const recall1Res = await app.request("/v1/recall", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: "billing retry backoff policy" }),
    });
    assert.equal(recall1Res.status, 200);
    const recall1 = (await recall1Res.json()) as {
      receiptId?: string;
      replayUrl?: string;
      atoms: Array<{ node: { id: string; slug: string }; score: number }>;
    };
    assert.ok(recall1.receiptId?.startsWith("rcpt_"), "expected rcpt_ receiptId on HTTP recall");
    assert.equal(recall1.replayUrl, `/graph?receipt=${recall1.receiptId}`);
    assert.ok(recall1.atoms.length >= 2);

    const initiallyFirst = recall1.atoms[0]!;
    const initiallySecond = recall1.atoms[1]!;

    // 2. Causal replay endpoint GET /v1/receipts/:id returns receipt + hydrated nodes.
    const replayRes = await app.request(`/v1/receipts/${recall1.receiptId}`);
    assert.equal(replayRes.status, 200);
    const replay = (await replayRes.json()) as {
      receipt: { id: string; query: string; outcomeStatus: string };
      nodes: Array<{ id: string }>;
      supersededNow: Array<{ nodeId: string; replacedByTitle?: string }>;
    };
    assert.equal(replay.receipt.id, recall1.receiptId);
    assert.equal(replay.receipt.outcomeStatus, "pending");
    assert.ok(replay.nodes.some((n) => n.id === noteA.id));
    assert.ok(replay.nodes.some((n) => n.id === noteB.id));
    assert.equal(replay.supersededNow.length, 0);

    // 3. Report outcome via MCP report_outcome (and verify anti-gaming + ranking boost!).
    const mcpServer = await createTroveMcpServerWithPrimer(store, auth, { policyStore, receiptStore });
    const client = new Client({ name: "wave2-receipts-client", version: "0.1.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([mcpServer.connect(serverTransport), client.connect(clientTransport)]);
    try {
      // MCP recall also stamps a receipt.
      const mcpRecallRes = await client.request({
        method: "tools/call",
        params: { name: "recall", arguments: { query: "billing retry backoff policy" } },
      });
      const mcpRecall = parseToolJson<{ receiptId?: string; replayUrl?: string }>(mcpRecallRes);
      assert.ok(mcpRecall.receiptId?.startsWith("rcpt_"), "expected rcpt_ receiptId on MCP recall");
      assert.equal(mcpRecall.replayUrl, `/graph?receipt=${mcpRecall.receiptId}`);

      // Anti-gaming: reporting an atom not in the receipt fails cleanly with INVALID_OUTCOME_ATOMS.
      const badOutcome = await client.request({
        method: "tools/call",
        params: {
          name: "report_outcome",
          arguments: {
            receiptId: recall1.receiptId,
            helped: ["non-existent-atom-id"],
          },
        },
      });
      assert.equal(badOutcome.isError, true);
      const badOutcomeJson = parseToolJson<{ error: string }>(badOutcome);
      assert.equal(badOutcomeJson.error, "INVALID_OUTCOME_ATOMS");

      // Mark the initially second-ranked note as helped and the first-ranked note as misled across two actors.
      const mcpOutcome = await client.request({
        method: "tools/call",
        params: {
          name: "report_outcome",
          arguments: {
            receiptId: recall1.receiptId,
            helped: [initiallySecond.node.slug],
            misled: [initiallyFirst.node.id],
            note: "Exponential jitter guidance resolved the incident.",
          },
        },
      });
      assert.notEqual(mcpOutcome.isError, true);
      const mcpOutcomeJson = parseToolJson<{ outcomeStatus: string }>(mcpOutcome);
      assert.equal(mcpOutcomeJson.outcomeStatus, "mixed");

      // Additional HTTP outcome from a second actor reinforces the utility prior cleanly.
      const httpOutcome = await app.request("/v1/outcomes", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          receiptId: recall1.receiptId,
          helped: [initiallySecond.node.id],
          misled: [initiallyFirst.node.id],
          actorId: "actor:reviewer-2",
        }),
      });
      assert.equal(httpOutcome.status, 200);

      // Re-run HTTP recall and assert the helped atom now outranks the misled atom!
      const recall2Res = await app.request("/v1/recall", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query: "billing retry backoff policy" }),
      });
      assert.equal(recall2Res.status, 200);
      const recall2 = (await recall2Res.json()) as {
        atoms: Array<{ node: { id: string }; score: number }>;
      };
      const boostedAtom = recall2.atoms.find((a) => a.node.id === initiallySecond.node.id);
      const demotedAtom = recall2.atoms.find((a) => a.node.id === initiallyFirst.node.id);
      assert.ok(boostedAtom && demotedAtom);
      assert.equal(
        recall2.atoms[0]?.node.id,
        initiallySecond.node.id,
        "helped atom should outrank misled atom after report_outcome",
      );
      assert.ok(boostedAtom.score > demotedAtom.score);

      // 4. Supersede noteA and verify GET /v1/receipts/:id reports Then-vs-Now drift.
      const replacementRes = await app.request("/v1/remember", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: "Billing retry backoff policy v2",
          type: "decision",
          summary: "Replaced linear retries with capped exponential backoff.",
          links: [{ toSlug: noteA.slug, predicate: "supersedes" }],
        }),
      });
      assert.equal(replacementRes.status, 201);

      const replayAfterRes = await app.request(`/v1/receipts/${recall1.receiptId}`);
      assert.equal(replayAfterRes.status, 200);
      const replayAfter = (await replayAfterRes.json()) as {
        receipt: { outcomeStatus: string };
        supersededNow: Array<{ nodeId: string; replacedByTitle?: string }>;
      };
      assert.equal(replayAfter.receipt.outcomeStatus, "mixed");
      const supDiff = replayAfter.supersededNow.find((d) => d.nodeId === noteA.id);
      assert.ok(supDiff, "expected noteA to appear in supersededNow");
      assert.equal(supDiff.replacedByTitle, "Billing retry backoff policy v2");
    } finally {
      await Promise.all([client.close(), mcpServer.close()]);
    }
  });

  it("exposes approved graduated skills dynamically in MCP skills/list and hides candidates/archived skills", async () => {
    const store = new InMemoryGraphStore({ embeddings: null });
    const graduatedSkillStore = new InMemoryGraduatedSkillStore();
    const ownerId = "owner-wave2-skills";
    const auth = authFor(ownerId);

    const app = createApp({
      store,
      driver: "memory",
      graduatedSkillStore,
      authorizeRequest: async () => auth,
    });

    // Seed a candidate graduated skill (as Hybrid Dream v2 does).
    const candidate = await graduatedSkillStore.upsertCandidate(ownerId, {
      slug: "stripe-dlq-replay",
      title: "Stripe DLQ Replay",
      description: "Safely replay dead-lettered Stripe webhooks in chronological order.",
      bodyMarkdown: "# Stripe DLQ Replay\n\n1. Inspect DLQ.\n2. Verify idempotency keys.\n3. Replay oldest-first.",
      sourceNodeIds: [],
      helpedEvidenceCount: 4,
    });
    assert.equal(candidate.status, "candidate");

    // HTTP lists the candidate.
    const listCandRes = await app.request("/v1/graduated-skills?status=candidate");
    assert.equal(listCandRes.status, 200);
    const listCandJson = (await listCandRes.json()) as { skills: Array<{ id: string; slug: string }> };
    assert.equal(listCandJson.skills.length, 1);
    assert.equal(listCandJson.skills[0]?.slug, "stripe-dlq-replay");

    const staticCatalog = await loadMcpSkillCatalog();
    const mcpServer = await createTroveMcpServerWithPrimer(store, auth, {
      skills: staticCatalog,
      graduatedSkillStore,
    });
    const client = new Client({ name: "wave2-skills-client", version: "0.1.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([mcpServer.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const skillsClient = new SkillsClient(client);

      // Before approval: candidate skill is NOT in MCP skills/list, while trove-workspace-guide IS present.
      const before = await skillsClient.list();
      const beforeNames = before.skills.map((s) => s.frontmatter.name);
      assert.ok(beforeNames.includes("trove-workspace-guide"), "trove-workspace-guide should be listed");
      assert.ok(!beforeNames.includes("stripe-dlq-replay"), "unapproved candidate must not be exposed in MCP skills/list");

      // Approve via HTTP POST /v1/graduated-skills/:id/approve.
      const approveRes = await app.request(`/v1/graduated-skills/${candidate.id}/approve`, {
        method: "POST",
      });
      assert.equal(approveRes.status, 200);
      const approveJson = (await approveRes.json()) as { skill: { status: string } };
      assert.equal(approveJson.skill.status, "active");

      // After approval: dynamically appears in MCP skills/list AND is readable!
      const after = await skillsClient.list();
      const afterNames = after.skills.map((s) => s.frontmatter.name);
      assert.ok(afterNames.includes("trove-workspace-guide"));
      assert.ok(afterNames.includes("stripe-dlq-replay"), "approved graduated skill must appear in MCP skills/list");

      const entry = after.skills.find((s) => s.frontmatter.name === "stripe-dlq-replay");
      assert.ok(entry);
      const readSkill = await skillsClient.read(entry);
      const skillText = "text" in readSkill ? readSkill.text : "";
      assert.match(skillText, /# Stripe DLQ Replay/);
      assert.match(skillText, /Verify idempotency keys/);

      // Archive via HTTP POST /v1/graduated-skills/:id/archive -> disappears from MCP skills/list.
      const archiveRes = await app.request(`/v1/graduated-skills/${candidate.id}/archive`, {
        method: "POST",
      });
      assert.equal(archiveRes.status, 200);
      const afterArchive = await skillsClient.list();
      assert.ok(
        !afterArchive.skills.some((s) => s.frontmatter.name === "stripe-dlq-replay"),
        "archived graduated skill must be hidden from MCP skills/list",
      );
    } finally {
      await Promise.all([client.close(), mcpServer.close()]);
    }
  });
});
