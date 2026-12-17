import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { remember } from "../src/agentOps.js";
import { performDream } from "../src/dream.js";
import { performRecall } from "../src/recall.js";
import { createReconcileJudgeFromEnv } from "../src/reconcile.js";
import { createApp } from "../src/server.js";
import { temporalAffinity, type TemporalScope } from "../src/temporalScope.js";
import { closeStore, isolateDatabase, makeNode, sleep, suiteStore, withEnv } from "./helpers.js";

await isolateDatabase("bitemporal-consolidation");

const ADMIN_TOKEN = "bitemp_admin_token_001";
const AUTH_ENV: Record<string, string | undefined> = {
  TROVE_SERVICE_TOKENS: `${ADMIN_TOKEN}|bitemp-admin|graph:admin,graph:read,graph:write`,
  CLERK_SECRET_KEY: undefined,
  CLERK_PUBLISHABLE_KEY: undefined,
  VITE_CLERK_PUBLISHABLE_KEY: undefined,
};

describe("bi-temporal source & node persistence, supersession non-revival, TTL, and derived_from hydration", () => {
  const { store, driver, context, stamp } = suiteStore("bitemporal");
  const app = createApp({ store, driver });
  const TAG = `bt${stamp}`;

  after(async () => {
    await closeStore(store);
  });

  it("persists source.occurredAt across ingest, sources, readSource, readSourcesByIds and uses occurredAt for Dream backfill recency", async () => {
    const backfillOccurredAt = "2025-01-10T08:30:00.000Z";
    const factEventTime = "2026-06-15T12:00:00.000Z";
    const newerOccurredAt = "2026-06-18T14:00:00.000Z";
    const topic = `GatewayTimeoutPolicy_${TAG}`;

    // 1. Capture a fact occurring in June 2026 stating timeout is 30 seconds.
    const factNode = await store.capture(
      {
        title: `${topic} timeout is 30 seconds`,
        type: "claim",
        summary: `${topic} request timeout is 30 seconds in production.`,
        content: `Production ${topic} timeout is set to 30 seconds.`,
        eventTime: factEventTime,
        validFrom: factEventTime,
        evidence: [],
        links: [],
      },
      context,
    );

    // 2. Backfill an OLDER source (occurredAt in Jan 2025, even though createdAt is today!)
    //    with a conflicting number (15 seconds).
    const olderIngested = await store.ingest(
      {
        kind: "transcript",
        title: `Historical ${topic} log (2025)`,
        contentText: `${topic} request timeout was 15 seconds in early 2025 staging.`,
        occurredAt: backfillOccurredAt,
        metadata: { tag: TAG, phase: "backfill" },
      },
      context,
    );
    assert.equal(olderIngested.source.occurredAt, backfillOccurredAt);

    // Verify occurredAt on sources(), readSource(), and readSourcesByIds().
    const listed = await store.sources({ limit: 50 }, context);
    const listedMatch = listed.find((s) => s.id === olderIngested.source.id);
    assert.ok(listedMatch, "ingested source must appear in sources()");
    assert.equal(listedMatch.occurredAt, backfillOccurredAt);

    const readBack = await store.readSource({ sourceId: olderIngested.source.id }, context);
    assert.ok(readBack, "readSource must return the ingested source");
    assert.equal(readBack.occurredAt, backfillOccurredAt);

    const byIds = await store.readSourcesByIds([olderIngested.source.id], context);
    const summary = byIds[olderIngested.source.id];
    assert.ok(summary, "readSourcesByIds must include the ingested source");
    assert.equal(summary.occurredAt, backfillOccurredAt);

    // 3. Run Dream: because olderIngested.occurredAt (2025-01-10) <= factNode.eventTime (2026-06-15),
    //    Dream MUST NOT flag a conflict against the backfilled source!
    const dreamAfterBackfill = await performDream(
      store,
      { budget: 50, now: new Date("2026-06-20T00:00:00.000Z") },
    );
    assert.equal(
      dreamAfterBackfill.newerSourceConflicts.some(
        (c) => c.nodeId === factNode.id && c.sourceId === olderIngested.source.id,
      ),
      false,
      "backfilled source with occurredAt older than node.eventTime must NOT be flagged as a newer conflict",
    );
    assert.equal(
      dreamAfterBackfill.semanticConflictCandidates.some(
        (c) => c.nodeId === factNode.id && c.sourceId === olderIngested.source.id,
      ),
      false,
      "backfilled older source must NOT appear in semanticConflictCandidates either",
    );

    // 4. Now ingest a genuinely NEWER source (occurredAt 2026-06-18 > 2026-06-15) with a conflicting value (45 seconds).
    const newerIngested = await store.ingest(
      {
        kind: "transcript",
        title: `Updated ${topic} config (June 2026)`,
        contentText: `${topic} request timeout is now 45 seconds after the latency incident.`,
        occurredAt: newerOccurredAt,
        metadata: { tag: TAG, phase: "newer" },
      },
      context,
    );
    assert.equal(newerIngested.source.occurredAt, newerOccurredAt);

    const dreamAfterNewer = await performDream(
      store,
      { budget: 50, now: new Date("2026-06-20T00:00:00.000Z") },
    );
    assert.ok(
      dreamAfterNewer.newerSourceConflicts.some(
        (c) => c.nodeId === factNode.id && c.sourceId === newerIngested.source.id,
      ),
      "source with occurredAt newer than node.eventTime must be detected as a conflict by Dream",
    );
  });

  it("persists node bi-temporal fields across capture, remember, update, read, search, and exportGraph", async () => {
    const validFrom = "2026-02-01T00:00:00.000Z";
    const validUntil = "2026-08-01T00:00:00.000Z";
    const eventTime = "2026-02-02T09:15:00.000Z";
    const consolidatedAt = "2026-03-01T10:00:00.000Z";
    const expiresAt = "2099-01-01T00:00:00.000Z";

    // capture()
    const captured = await store.capture(
      {
        title: `BitemporalCaptured_${TAG}`,
        type: "claim",
        summary: `Bi-temporal capture verification token ${TAG}.`,
        content: `Detailed body for bi-temporal capture ${TAG}.`,
        validFrom,
        validUntil,
        eventTime,
        consolidatedAt,
        expiresAt,
        evidence: [],
        links: [],
      },
      context,
    );
    assert.equal(captured.validFrom, validFrom);
    assert.equal(captured.validUntil, validUntil);
    assert.equal(captured.eventTime, eventTime);
    assert.equal(captured.consolidatedAt, consolidatedAt);
    assert.equal(captured.expiresAt, expiresAt);

    // read()
    const readNode = await store.read({ nodeId: captured.id }, context);
    assert.ok(readNode);
    assert.equal(readNode.validFrom, validFrom);
    assert.equal(readNode.validUntil, validUntil);
    assert.equal(readNode.eventTime, eventTime);
    assert.equal(readNode.consolidatedAt, consolidatedAt);
    assert.equal(readNode.expiresAt, expiresAt);

    // search()
    const searchRes = await store.search(
      { query: `BitemporalCaptured_${TAG}`, mode: "lexical", includeTextUnits: false, limit: 10 },
      context,
    );
    const searchHit = searchRes.nodes.find((n) => n.id === captured.id);
    assert.ok(searchHit, "captured bi-temporal node must appear in search()");
    assert.equal(searchHit.validFrom, validFrom);
    assert.equal(searchHit.validUntil, validUntil);
    assert.equal(searchHit.eventTime, eventTime);
    assert.equal(searchHit.consolidatedAt, consolidatedAt);
    assert.equal(searchHit.expiresAt, expiresAt);

    // exportGraph()
    const exported = await store.exportGraph(context, { includeContent: false, includeViews: false });
    const exportedHit = exported.nodes.find((n) => n.id === captured.id);
    assert.ok(exportedHit, "captured bi-temporal node must appear in exportGraph()");
    assert.equal(exportedHit.validFrom, validFrom);
    assert.equal(exportedHit.validUntil, validUntil);
    assert.equal(exportedHit.eventTime, eventTime);
    assert.equal(exportedHit.consolidatedAt, consolidatedAt);
    assert.equal(exportedHit.expiresAt, expiresAt);

    // update()
    const nextValidUntil = "2026-12-31T23:59:59.000Z";
    const nextConsolidatedAt = "2026-04-01T00:00:00.000Z";
    const updated = await store.update(
      {
        nodeId: captured.id,
        baseRevisionId: captured.revisionId,
        summary: `Updated bi-temporal summary ${TAG}.`,
        validUntil: nextValidUntil,
        consolidatedAt: nextConsolidatedAt,
      },
      context,
    );
    assert.ok(updated && !("conflict" in updated));
    assert.equal(updated.validFrom, validFrom);
    assert.equal(updated.eventTime, eventTime);
    assert.equal(updated.validUntil, nextValidUntil);
    assert.equal(updated.consolidatedAt, nextConsolidatedAt);
    assert.equal(updated.expiresAt, expiresAt);

    // remember() create + update
    const remTitle = `BitemporalRemembered_${TAG}`;
    const remValidFrom = "2026-05-01T00:00:00.000Z";
    const remEventTime = "2026-05-02T00:00:00.000Z";
    const remExpiresAt = "2098-06-01T00:00:00.000Z";
    const created = await remember(
      store,
      {
        title: remTitle,
        type: "decision",
        summary: `Initial remembered decision ${TAG}.`,
        validFrom: remValidFrom,
        eventTime: remEventTime,
        expiresAt: remExpiresAt,
      },
      context,
    );
    assert.equal(created.action, "created");
    assert.equal(created.node.validFrom, remValidFrom);
    assert.equal(created.node.eventTime, remEventTime);
    assert.equal(created.node.expiresAt, remExpiresAt);

    const revisedValidUntil = "2027-01-01T00:00:00.000Z";
    const revised = await remember(
      store,
      {
        title: remTitle,
        type: "decision",
        summary: `Revised remembered decision ${TAG}.`,
        validUntil: revisedValidUntil,
      },
      context,
    );
    assert.equal(revised.action, "updated");
    assert.equal(revised.node.validFrom, remValidFrom);
    assert.equal(revised.node.eventTime, remEventTime);
    assert.equal(revised.node.validUntil, revisedValidUntil);
    assert.equal(revised.node.expiresAt, remExpiresAt);
  });

  it("preserves superseded status across maintenanceOnly consolidation updates, while normal updates revive the node", async () => {
    const initialEventTime = "2025-11-01T10:00:00.000Z";
    const initialValidFrom = "2025-11-01T10:00:00.000Z";

    const nodeA = await store.capture(
      {
        title: `DeployCadenceOld_${TAG}`,
        type: "claim",
        summary: `Deploy cadence is weekly on Mondays (${TAG}).`,
        content: `Legacy weekly deploy schedule (${TAG}).`,
        eventTime: initialEventTime,
        validFrom: initialValidFrom,
        evidence: [],
        links: [],
      },
      context,
    );

    const nodeB = await store.capture(
      {
        title: `DeployCadenceNew_${TAG}`,
        type: "claim",
        summary: `Deploy cadence is now continuous on merge (${TAG}).`,
        content: `Continuous deployment replaced weekly deploys (${TAG}).`,
        eventTime: "2026-01-15T10:00:00.000Z",
        validFrom: "2026-01-15T10:00:00.000Z",
        evidence: [],
        links: [{ toSlug: nodeA.slug, predicate: "supersedes" }],
      },
      context,
    );

    const beforeMaint = await store.supersededBy([nodeA.id], context);
    assert.equal(beforeMaint.get(nodeA.id)?.byNodeId, nodeB.id, "node A must initially be superseded by node B");

    await sleep(5);

    // Maintenance-only consolidation update: stamps consolidatedAt, preserves eventTime/validFrom,
    // prefixes change_reason with "consolidation:", and MUST NOT revive A!
    const maintUpdated = await store.update(
      {
        nodeId: nodeA.id,
        baseRevisionId: nodeA.revisionId,
        summary: `Normalized: Deploy cadence was weekly on Mondays (${TAG}).`,
        maintenanceOnly: true,
        changeReason: "normalize-summary",
      },
      context,
    );
    assert.ok(maintUpdated && !("conflict" in maintUpdated));
    assert.ok(maintUpdated.consolidatedAt, "maintenanceOnly update must stamp consolidatedAt");
    assert.equal(maintUpdated.eventTime, initialEventTime, "maintenanceOnly must preserve eventTime");
    assert.equal(maintUpdated.validFrom, initialValidFrom, "maintenanceOnly must preserve validFrom");

    const afterMaint = await store.supersededBy([nodeA.id], context);
    assert.equal(
      afterMaint.get(nodeA.id)?.byNodeId,
      nodeB.id,
      "maintenanceOnly update MUST NOT revive a superseded node",
    );

    await sleep(5);

    // Genuine normal (non-maintenance) human/agent update DOES revive A.
    const humanRevived = await store.update(
      {
        nodeId: nodeA.id,
        baseRevisionId: maintUpdated.revisionId,
        summary: `Human override: weekly deploy cadence reinstated (${TAG}).`,
        changeReason: "policy-reverted",
      },
      context,
    );
    assert.ok(humanRevived && !("conflict" in humanRevived));

    const afterHuman = await store.supersededBy([nodeA.id], context);
    assert.equal(
      afterHuman.has(nodeA.id),
      false,
      "a normal (non-maintenance) update after supersession must revive node A",
    );
  });

  it("uses eventTime ?? validFrom ?? updatedAt in temporalAffinity, renderRecallAtom, and reconcile judgePrompt", async () => {
    const now = new Date("2026-09-03T12:00:00.000Z");
    const january: TemporalScope = {
      kind: "interval",
      from: "2026-01-01T00:00:00.000Z",
      until: "2026-02-01T00:00:00.000Z",
      label: "January 2026",
      phrase: "in January",
    };
    const recency: TemporalScope = {
      kind: "recency",
      from: null,
      until: null,
      label: "now",
      phrase: "currently",
    };

    // 1. temporalAffinity: older eventTime edited today still matches January, not September.
    const editedTodayOldEvent = temporalAffinity(
      january,
      {
        updatedAt: now.toISOString(),
        eventTime: "2026-01-18T00:00:00.000Z",
        edges: [],
      },
      now,
    );
    assert.equal(editedTodayOldEvent, 1, "eventTime in January must score 1 for January interval even if updatedAt is today");

    const recencyOldEvent = temporalAffinity(
      recency,
      { updatedAt: now.toISOString(), eventTime: "2023-01-01T00:00:00.000Z", edges: [] },
      now,
    );
    const recencyFreshEvent = temporalAffinity(
      recency,
      { updatedAt: now.toISOString(), eventTime: now.toISOString(), edges: [] },
      now,
    );
    assert.ok(recencyOldEvent !== null && recencyFreshEvent !== null);
    assert.ok(
      recencyFreshEvent > recencyOldEvent,
      "recency affinity must decay by eventTime even when both nodes share today's updatedAt",
    );

    const endedByValidUntil = temporalAffinity(
      recency,
      {
        updatedAt: now.toISOString(),
        validFrom: "2025-01-01T00:00:00.000Z",
        validUntil: "2025-12-31T00:00:00.000Z",
        edges: [],
      },
      now,
    );
    assert.equal(endedByValidUntil, 0, "node whose validUntil is in the past must score 0 for recency");

    // 2. renderRecallAtom via performRecall: edited today, still dated by eventTime.
    const oldEventDate = "2025-02-14T10:00:00.000Z";
    const recallNode = await store.capture(
      {
        title: `ZephyrRetrospective_${TAG}`,
        type: "claim",
        summary: `ZephyrRetrospective_${TAG} shipped its v1 kernel.`,
        content: `Historical milestone for ZephyrRetrospective_${TAG}.`,
        eventTime: oldEventDate,
        evidence: [],
        links: [],
      },
      context,
    );
    const editedRecallNode = await store.update(
      {
        nodeId: recallNode.id,
        baseRevisionId: recallNode.revisionId,
        summary: `ZephyrRetrospective_${TAG} shipped its v1 kernel (copy-edited).`,
      },
      context,
    );
    assert.ok(editedRecallNode && !("conflict" in editedRecallNode));

    const recalled = await performRecall(
      store,
      { query: `ZephyrRetrospective_${TAG}`, tokenBudget: 2000 },
      context,
    );
    assert.ok(
      recalled.context.includes("dated 2025-02-14"),
      `renderRecallAtom must date atom by eventTime (2025-02-14), got:\n${recalled.context}`,
    );
    const recalledAtom = recalled.atoms.find((a) => a.node.id === recallNode.id);
    assert.ok(recalledAtom);
    assert.equal(recalledAtom.node.eventTime, oldEventDate);

    // 3. reconcile judgePrompt uses eventTime ?? validFrom ?? updatedAt.
    const capturedPrompts: string[] = [];
    const savedFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as {
          messages?: Array<{ role: string; content: string }>;
        };
        const userMsg = parsed.messages?.find((m) => m.role === "user")?.content ?? "";
        capturedPrompts.push(userMsg);
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    verdicts: [
                      {
                        index: 1,
                        title: `OldJudgeAtom_${TAG}`,
                        verdict: "related",
                        confidence: 0.9,
                        reason: "test",
                      },
                    ],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch;

      await withEnv(
        {
          TROVE_RECONCILE_JUDGE: "1",
          OPENAI_API_KEY: "sk-test-judge-prompt-key",
          OPENAI_BASE_URL: "https://api.openai.com/v1",
        },
        async () => {
          const judge = createReconcileJudgeFromEnv();
          assert.ok(judge, "createReconcileJudgeFromEnv must return a judge when configured");
          const newNode = makeNode({
            title: `NewJudgeAtom_${TAG}`,
            eventTime: "2025-03-01T00:00:00.000Z",
            updatedAt: "2026-12-17T00:00:00.000Z",
          });
          const existingNode = makeNode({
            title: `OldJudgeAtom_${TAG}`,
            validFrom: "2024-08-10T00:00:00.000Z",
            updatedAt: "2026-12-17T00:00:00.000Z",
          });
          await judge({ newNode, candidates: [existingNode] });
        },
      );
    } finally {
      globalThis.fetch = savedFetch;
    }

    assert.equal(capturedPrompts.length, 1);
    assert.ok(
      capturedPrompts[0]!.includes("NEW (2025-03-01T00:00:00.000Z):"),
      `judgePrompt must use newNode.eventTime, got:\n${capturedPrompts[0]}`,
    );
    assert.ok(
      capturedPrompts[0]!.includes("EXISTING [1] (2024-08-10T00:00:00.000Z):"),
      `judgePrompt must use candidate.validFrom when eventTime is absent, got:\n${capturedPrompts[0]}`,
    );
    assert.equal(
      capturedPrompts[0]!.includes("2026-12-17T00:00:00.000Z"),
      false,
      "judgePrompt must NOT fall back to updatedAt when eventTime/validFrom exist",
    );
  });

  it("enforces Node TTL (expiresAt): excluded by default, visible via includeExpired & HTTP query, tombstoned as expired by Dream", async () => {
    const marker = `EphemeralSecret_${TAG}`;
    const anchor = await store.capture(
      {
        title: `AnchorAlive_${TAG}`,
        type: "claim",
        summary: `Long-lived anchor node ${TAG}.`,
        content: `Long-lived anchor body ${TAG}.`,
        expiresAt: "2099-12-31T00:00:00.000Z",
        evidence: [],
        links: [],
      },
      context,
    );

    const expired = await store.capture(
      {
        title: `ExpiredCache_${TAG}`,
        type: "claim",
        summary: `Temporary note containing ${marker}.`,
        content: `Expired content with unique token ${marker}.`,
        expiresAt: "2020-01-01T00:00:00.000Z",
        evidence: [],
        links: [{ toSlug: anchor.slug, predicate: "relates_to" }],
      },
      context,
    );

    // Excluded by default from search, grep, read, recall, neighborhood, exportGraph.
    const searchRes = await store.search(
      { query: marker, mode: "lexical", includeTextUnits: false, limit: 10 },
      context,
    );
    assert.equal(searchRes.nodes.some((n) => n.id === expired.id), false, "expired node must be excluded from search");

    const grepRes = await store.grep({ pattern: marker, scope: "nodes", limit: 10 }, context);
    assert.equal(grepRes.matches.some((m) => m.nodeId === expired.id), false, "expired node must be excluded from grep");

    assert.equal(await store.read({ slug: expired.slug }, context), null, "read by slug must hide expired node");
    assert.equal(await store.read({ nodeId: expired.id }, context), null, "read by nodeId must hide expired node");

    const recallRes = await performRecall(store, { query: marker, tokenBudget: 2000 }, context);
    assert.equal(recallRes.atoms.some((a) => a.node.id === expired.id), false, "expired node must be excluded from recall");

    const hood = await store.neighborhood({ nodeId: anchor.id, depth: 1 }, context);
    assert.equal(hood.nodes.some((n) => n.id === expired.id), false, "expired node must be excluded from neighborhood");

    const exported = await store.exportGraph(context, { includeContent: false, includeViews: false });
    assert.equal(exported.nodes.some((n) => n.id === expired.id), false, "expired node must be excluded from exportGraph");

    // Visible via read({ includeExpired: true }) and GET /v1/nodes/:slug?includeExpired=true.
    const includedRead = await store.read({ slug: expired.slug, includeExpired: true }, context);
    assert.ok(includedRead, "read({ includeExpired: true }) must return the expired node");
    assert.equal(includedRead.id, expired.id);

    await withEnv(AUTH_ENV, async () => {
      const hiddenHttp = await app.request(`/v1/nodes/${encodeURIComponent(expired.slug)}`, {
        method: "GET",
        headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
      });
      assert.equal(hiddenHttp.status, 404, "GET /v1/nodes/:slug must return 404 for expired node by default");

      const visibleHttp = await app.request(
        `/v1/nodes/${encodeURIComponent(expired.slug)}?includeExpired=true`,
        {
          method: "GET",
          headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
        },
      );
      assert.equal(visibleHttp.status, 200, "GET /v1/nodes/:slug?includeExpired=true must return 200");
      const body = (await visibleHttp.json()) as { node: { id: string; expiresAt: string } };
      assert.equal(body.node.id, expired.id);
      assert.equal(body.node.expiresAt, "2020-01-01T00:00:00.000Z");
    });

    // Dream tombstones expired nodes with reason: "expired".
    const dreamRes = await performDream(store, { budget: 10 });
    const retiredEntry = dreamRes.retired.find((r) => r.nodeId === expired.id);
    assert.ok(retiredEntry, "Dream must tombstone expired node");
    assert.equal(retiredEntry.reason, "expired");
    assert.equal(retiredEntry.slug, expired.slug);

    // After tombstoning, even includeExpired: true does not return a soft-deleted node.
    assert.equal(
      await store.read({ nodeId: expired.id, includeExpired: true }, context),
      null,
      "tombstoned expired node must no longer appear in active reads",
    );
  });

  it("hydrates transitive leaf TextUnits and SourceSummary onto reflections via derived_from edges with citation provenance", async () => {
    const uniqueSourcePhrase = `CobaltTelemetryAnchor_${TAG}`;
    const reflectionKeyword = `ObsidianSynthesisPattern_${TAG}`;

    // Source S
    const ingested = await store.ingest(
      {
        kind: "transcript",
        title: `Source Transcript ${TAG}`,
        contentText: `During the deployment review, ${uniqueSourcePhrase} confirmed zero packet loss across all regions.`,
        occurredAt: "2026-04-10T11:00:00.000Z",
        metadata: { tag: TAG },
      },
      context,
    );
    const leafUnit = ingested.textUnits[0];
    assert.ok(leafUnit, "ingested source must produce at least one TextUnit");

    // Episode node E directly citing Source S
    const episode = await store.capture(
      {
        title: `Episode Review ${TAG}`,
        type: "claim",
        summary: `Episode recorded ${uniqueSourcePhrase} during deployment.`,
        content: `Episode transcript summary for ${uniqueSourcePhrase}.`,
        evidence: [
          {
            sourceId: ingested.source.id,
            textUnitId: leafUnit.id,
            selector: { quote: uniqueSourcePhrase },
          },
        ],
        links: [],
      },
      context,
    );

    // Reflection node R with NO direct citation to S, linked ONLY via derived_from -> E
    const reflection = await store.capture(
      {
        title: `${reflectionKeyword}`,
        type: "pattern",
        summary: `${reflectionKeyword}: repeated telemetry audits verify regional stability.`,
        content: `${reflectionKeyword} synthesizes cross-session deployment reliability trends.`,
        evidence: [],
        links: [{ toSlug: episode.slug, predicate: "derived_from" }],
      },
      context,
    );

    const recalled = await performRecall(
      store,
      {
        query: reflectionKeyword,
        includeEvidence: true,
        bodies: true,
        tokenBudget: 4000,
      },
      context,
    );

    const reflectionAtom = recalled.atoms.find((a) => a.node.id === reflection.id);
    assert.ok(reflectionAtom, "reflection node R must be returned in recall atoms");
    assert.equal(
      reflectionAtom.provenance,
      "citation",
      "reflection R with transitive derived_from -> E -> S must receive 'citation' provenance, not 'agent_inference'",
    );
    assert.equal(
      recalled.context.includes(`${reflectionKeyword} [pattern/direct] (${reflection.slug})`) &&
        recalled.context.includes("AGENT INFERENCE"),
      false,
      "hydrated reflection must not be rendered as AGENT INFERENCE",
    );
    assert.ok(
      recalled.citations.some((c) => c.nodeId === reflection.id && c.sourceId === ingested.source.id && c.textUnitId === leafUnit.id),
      `expected hydrated leaf citation from S (${ingested.source.id}) onto R (${reflection.id}); got ${JSON.stringify(recalled.citations)}`,
    );
    const hydratedSource = recalled.sources?.[ingested.source.id];
    assert.ok(hydratedSource, "recalled.sources must hydrate SourceSummary for leaf source S");
    assert.equal(hydratedSource.title, `Source Transcript ${TAG}`);
    assert.equal(hydratedSource.occurredAt, "2026-04-10T11:00:00.000Z");
  });
});
