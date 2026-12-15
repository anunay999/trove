import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { remember } from "../src/agentOps.js";
import { createGraphStore } from "../src/createStore.js";
import { DREAM_PAGE_MARKER, newerSpanChangesValue, performDream } from "../src/dream.js";
import { createLlmDreamModelFromEnv } from "../src/dreamModel.js";
import { jobResultAs } from "../src/jobResults.js";
import { runJobKind, type DreamModel, type JobHost } from "../src/jobs.js";
import { UserStore } from "../src/users.js";
import { closeStore, hasPostgres, isolateDatabase, sleep, suiteStore, withEnv } from "./helpers.js";

await isolateDatabase("dream");

describe("dream (offline consolidation)", () => {
  const { store, context, stamp } = suiteStore("dream");

  after(async () => {
    await closeStore(store);
  });

  it("detects a newer span that changes a note's number, and nothing looser", () => {
    const note = { title: "Falcon port", summary: "Falcon port is 8787", content: null };
    assert.equal(newerSpanChangesValue(note, "Falcon now listens on port 9090."), true);
    assert.equal(newerSpanChangesValue(note, "Falcon port is 8787, confirmed."), false, "same value");
    assert.equal(newerSpanChangesValue(note, "Heron port is 9090."), false, "different subject");
    assert.equal(newerSpanChangesValue(note, "Falcon port docs were rewritten."), false, "no number");
  });

  it("re-points a supersession that a later revision turned around", async () => {
    const marker = `dreamrevive${stamp}`;
    const original = await remember(store, { title: `${marker} port`, type: "claim", summary: `${marker} port is v1` }, context);
    const variant = await remember(store, { title: `port for ${marker}`, type: "claim", summary: `${marker} port is v2` }, context);
    const edge = await store.link({ fromSlug: variant.node.slug, toSlug: original.node.slug, predicate: "supersedes", weight: 1 }, context);
    assert.ok(edge);
    await sleep(15);
    await remember(store, { title: `${marker} port`, type: "claim", summary: `${marker} port is v3` }, context);

    const result = await performDream(store, { pages: false });
    const resolved = result.supersessionsResolved.find((entry) => entry.expiredEdgeId === edge.id);
    assert.ok(resolved, "the stale edge is replaced");
    assert.equal(resolved.currentNodeId, original.node.id);
    assert.equal(resolved.supersededNodeId, variant.node.id);

    const marks = await store.supersededBy([original.node.id, variant.node.id], context);
    assert.equal(marks.has(original.node.id), false, "the revised note reads as current");
    assert.equal(marks.get(variant.node.id)?.byNodeId, original.node.id, "the old successor is now the superseded one");
    const lint = await store.lint(context);
    assert.equal(lint.findings.some((finding) => finding.entityId === edge.id), false, "nothing left to curate");
  });

  it("leaves a supersession alone when both sides changed after it", async () => {
    const marker = `dreamboth${stamp}`;
    const original = await remember(store, { title: `${marker} owner`, type: "claim", summary: `${marker} owner is Platform` }, context);
    const variant = await remember(store, { title: `owner of ${marker}`, type: "claim", summary: `${marker} owner is Billing` }, context);
    const edge = await store.link({ fromSlug: variant.node.slug, toSlug: original.node.slug, predicate: "supersedes", weight: 1 }, context);
    assert.ok(edge);
    await sleep(15);
    await remember(store, { title: `${marker} owner`, type: "claim", summary: `${marker} owner is Growth` }, context);
    await remember(store, { title: `owner of ${marker}`, type: "claim", summary: `${marker} owner is Support` }, context);

    const result = await performDream(store, { pages: false });
    assert.ok(result.supersessionsAmbiguous.some((entry) => entry.edgeId === edge.id));
    assert.equal(result.supersessionsResolved.some((entry) => entry.expiredEdgeId === edge.id), false);
  });

  it("reports newer sources that disagree with a note and sources nobody cites", async () => {
    const marker = `dreamverify${stamp}`;
    await store.ingest({ kind: "agent_note", title: `${marker} log 1`, contentText: `Event: ${marker} gateway port is 8787.`, metadata: {} }, context);
    const note = await remember(store, {
      title: `${marker} gateway port`,
      type: "claim",
      summary: `${marker} gateway port is 8787`,
      evidence: [{ quote: `${marker} gateway port is 8787` }],
    }, context);
    await sleep(15);
    const later = await store.ingest({ kind: "agent_note", title: `${marker} log 2`, contentText: `Event: ${marker} gateway port moved to 9090.`, metadata: {} }, context);

    const result = await performDream(store, { pages: false, budget: 1000 });
    const conflict = result.newerSourceConflicts.find((entry) => entry.nodeId === note.node.id);
    assert.ok(conflict, "the newer span is reported against the note");
    assert.equal(conflict.sourceId, later.source.id);
    assert.ok(result.uncitedSources.count >= 1);
    const notes = await store.read({ nodeId: note.node.id }, context, { trackAccess: false });
    assert.equal(notes?.summary, `${marker} gateway port is 8787`, "verification never rewrites the note");
  });

  it("keeps one page per hub, quoting its current notes, and is idempotent", async () => {
    const marker = `dreampage${stamp}`;
    const hub = await remember(store, { title: `${marker} billing`, type: "project", summary: `The ${marker} billing project.` }, context);
    for (const [i, fact] of ["refunds within 30 days", "invoices monthly", "Stripe is the processor"].entries()) {
      await remember(store, {
        title: `${marker} billing fact ${i}`,
        type: "claim",
        summary: `${marker} ${fact}`,
        links: [{ toSlug: hub.node.slug, predicate: "part_of" }],
      }, context);
    }

    const first = await performDream(store, {});
    assert.ok(first.pages.written.includes(`${hub.node.slug}-page`));
    const page = await store.read({ slug: `${hub.node.slug}-page` }, context, { trackAccess: false });
    assert.ok(page);
    assert.ok(page.content?.startsWith(DREAM_PAGE_MARKER));
    assert.match(page.content ?? "", new RegExp(`${marker} refunds within 30 days`));

    const second = await performDream(store, {});
    assert.equal(second.pages.written.includes(`${hub.node.slug}-page`), false, "unchanged notes leave the page alone");
  });

  it("retires unused, unlinked, uncited notes only when asked", async () => {
    const marker = `dreamnoise${stamp}`;
    const noise = await remember(store, { title: `${marker} dashboard looked green`, type: "claim", summary: `${marker} panel was green.` }, context);
    const future = new Date(Date.now() + 10 * 86_400_000);

    const keep = await performDream(store, { pages: false, now: future });
    assert.equal(keep.retired.some((entry) => entry.nodeId === noise.node.id), false, "off by default");

    const retire = await performDream(store, { pages: false, now: future, retireAfterDays: 1 });
    assert.ok(retire.retired.some((entry) => entry.nodeId === noise.node.id));
    assert.equal(await store.read({ nodeId: noise.node.id }, context, { trackAccess: false }), null, "tombstoned out of reads");
  });

  it("retires a note superseded for a week and dated snapshots beyond the newest three, only when asked", async () => {
    const marker = `dreamreplaced${stamp}`;
    const old = await remember(store, { title: `${marker} cache size`, type: "claim", summary: `${marker} cache is 1 GB` }, context);
    const current = await remember(store, { title: `${marker} cache size now`, type: "claim", summary: `${marker} cache is 4 GB` }, context);
    assert.ok(await store.link({ fromNodeId: current.node.id, toNodeId: old.node.id, predicate: "supersedes", weight: 1 }, context));
    const sweeps = [];
    for (const day of ["01", "02", "03", "04", "05"]) {
      sweeps.push(await remember(store, { title: `${marker} night sweep 2026-11-${day}`, type: "claim", summary: `${marker} sweep on day ${day} found nothing.` }, context));
      await sleep(5);
    }
    const options = { pages: false, retireSupersededAfterDays: 7, keepSeries: 3 };

    const tooSoon = await performDream(store, { ...options, keepSeries: null, now: new Date(Date.now() + 6 * 86_400_000) });
    assert.equal(tooSoon.retired.some((entry) => entry.nodeId === old.node.id), false, "a week has not passed");

    const later = await performDream(store, { ...options, now: new Date(Date.now() + 8 * 86_400_000) });
    const retired = new Map(later.retired.map((entry) => [entry.nodeId, entry.reason]));
    assert.equal(retired.get(old.node.id), "superseded");
    assert.equal(retired.has(current.node.id), false, "the note that replaced it stays");
    assert.deepEqual(sweeps.map((sweep) => retired.get(sweep.node.id) ?? "kept"), ["series", "series", "kept", "kept", "kept"]);
    assert.equal(await store.read({ nodeId: old.node.id }, context, { trackAccess: false }), null);
  });

  // The memory store ignores owners, so a made-up owner id still sees these notes.
  it("leaves a shared space alone", { skip: hasPostgres() }, async () => {
    const marker = `dreamshared${stamp}`;
    const old = await remember(store, { title: `${marker} region`, type: "claim", summary: `${marker} runs in us-east` }, context);
    const current = await remember(store, { title: `${marker} region now`, type: "claim", summary: `${marker} runs in eu-west` }, context);
    assert.ok(await store.link({ fromNodeId: current.node.id, toNodeId: old.node.id, predicate: "supersedes", weight: 1 }, context));
    const asSpace = (kind: "shared" | "private") => Object.assign(Object.create(store), { spaceKind: async () => kind });
    const input = { ownerId: "00000000-0000-0000-0000-00000000beef", pages: false, retireSupersededAfterDays: 7, now: new Date(Date.now() + 8 * 86_400_000) };
    assert.equal((await performDream(asSpace("shared"), input)).retired.some((entry) => entry.nodeId === old.node.id), false);
    assert.equal((await performDream(asSpace("private"), input)).retired.some((entry) => entry.nodeId === old.node.id), true, "the same note goes in a private space");
  });

  it("is scheduled per owner only when TROVE_DREAM=1", { skip: !hasPostgres() }, async () => {
    const users = new UserStore({ connectionString: process.env.DATABASE_URL as string });
    let ownerId: string;
    try {
      ownerId = (await users.ensureUser({ clerkUserId: `dream-owner-${stamp}`, email: `dream-owner-${stamp}@example.com` })).id;
    } finally {
      await users.close();
    }
    const ownerContext = { ...context, ownerId };
    assert.equal(await store.spaceKind?.(ownerId), "private", "a person's owner id is their private space");
    await withEnv({ TROVE_DREAM: undefined }, async () => {
      await remember(store, { title: `dreamsched off ${stamp}`, type: "claim", summary: "scheduling stays off by default" }, ownerContext);
      const jobs = await store.jobs({ kind: "dream", limit: 50 }, ownerContext);
      assert.equal(jobs.some((job) => job.dedupeKey === `maintenance:dream:${ownerContext.ownerId}`), false);
    });
    await withEnv({ TROVE_DREAM: "1" }, async () => {
      await remember(store, { title: `dreamsched on ${stamp}`, type: "claim", summary: "now a dream is queued for this owner" }, ownerContext);
      const jobs = await store.jobs({ kind: "dream", limit: 50 }, ownerContext);
      const scheduled = jobs.find((job) => job.dedupeKey === `maintenance:dream:${ownerContext.ownerId}` && job.status === "pending");
      assert.ok(scheduled);
      assert.equal(scheduled.payload.pages, false, "a scheduled dream adds no pages");
      assert.equal(scheduled.payload.retireSupersededAfterDays, 7);
      assert.equal(scheduled.payload.keepSeries, 3);
    });
  });

  it("schedules dream in single-tenant self-hosted mode (owner === null) when TROVE_DREAM=1", async () => {
    await withEnv({ TROVE_DREAM: undefined }, async () => {
      await remember(store, { title: `dreamselfhost off ${stamp}`, type: "claim", summary: "off by default" }, context);
      const jobs = await store.jobs({ kind: "dream", limit: 50 });
      assert.equal(jobs.some((job) => job.dedupeKey === "maintenance:dream:__default__"), false);
    });
    await withEnv({ TROVE_DREAM: "1" }, async () => {
      await remember(store, { title: `dreamselfhost on ${stamp}`, type: "claim", summary: "scheduled for default self-hosted graph" }, context);
      const jobs = await store.jobs({ kind: "dream", limit: 50 });
      const scheduled = jobs.find((job) => job.dedupeKey === "maintenance:dream:__default__" && job.status === "pending");
      assert.ok(scheduled, "expected maintenance:dream:__default__ job to be enqueued");
      assert.equal(scheduled.ownerId, null);
      assert.equal(scheduled.payload.ownerId, null);
      assert.equal(scheduled.payload.pages, false);
      assert.equal(scheduled.payload.retireSupersededAfterDays, 7);
      assert.equal(scheduled.payload.keepSeries, 3);
    });
  });

  it("wires createLlmDreamModelFromEnv and passes host.dreamModel into dream job execution", async () => {
    const clearLlm = {
      TROVE_LLM_PROVIDER: undefined,
      BASETEN_API_KEY: undefined,
      OPENROUTER_API_KEY: undefined,
      OPENAI_API_KEY: undefined,
      OPENAI_BASE_URL: undefined,
    };
    withEnv(clearLlm, () => {
      assert.equal(createLlmDreamModelFromEnv(), null, "offline when no LLM key is configured");
    });
    withEnv({ ...clearLlm, OPENAI_API_KEY: "sk-test" }, () => {
      const fromEnv = createLlmDreamModelFromEnv();
      assert.ok(fromEnv, "returns a DreamModel when an LLM provider is configured");
      assert.equal(fromEnv.model, "gpt-4o-mini");
    });

    const marker = `dreamstage2${stamp}`;
    const hub = await remember(store, { title: `${marker} platform`, type: "project", summary: `The ${marker} platform.` }, context);
    for (let i = 0; i < 3; i += 1) {
      await remember(store, {
        title: `${marker} fact ${i}`,
        type: "claim",
        summary: `${marker} convention ${i}`,
        links: [{ toSlug: hub.node.slug, predicate: "part_of" }],
      }, context);
    }

    let dreamModelCalls = 0;
    const fakeDreamModel: DreamModel = {
      model: "fake-dream-llm",
      async complete({ prompt }) {
        dreamModelCalls += 1;
        if (prompt.includes("ELI5 overview")) {
          return JSON.stringify({ narrative: `Overview for ${marker} platform.` });
        }
        return JSON.stringify({ skip: true });
      },
    };
    const host: JobHost = {
      store,
      reconcileJudge: null,
      dreamModel: fakeDreamModel,
      prune: async () => ({ jobs: 0, events: 0 }),
      refreshEmbeddings: async (ownerId) => ({
        provider: "none",
        model: "unconfigured",
        status: "skipped_no_embedding_provider",
        ownerId,
        chunkedSources: 0,
        missing: { nodeRevisions: 0, textChunks: 0 },
      }),
    };

    const result = await runJobKind(host, { id: `dream-job-${stamp}`, kind: "dream", payload: { pages: true, budget: 10 } });
    assert.ok(dreamModelCalls > 0, "BUILTIN_RUNNERS.dream must forward host.dreamModel to performDream");
    assert.ok(Number((result as { llmCallsUsed?: number }).llmCallsUsed) > 0);
  });

  it("runs Stage 2 dreamModel end-to-end via createGraphStore({ dreamModel }).store.runJob including TROVE_DREAM=1 single-tenant scheduling", async () => {
    const marker = `dreame2e${stamp}`;
    let patternCalls = 0;
    let narrativeCalls = 0;
    const fakeDreamModel: DreamModel = {
      model: "fake-e2e-dream-llm",
      async complete({ prompt }) {
        if (prompt.includes("reusable rule")) {
          patternCalls += 1;
          return JSON.stringify({
            title: `${marker} operational pattern`,
            summary: `Synthesized pattern for ${marker} dense hub.`,
            content: `All ${marker} services follow unified retry and idempotency conventions.`,
          });
        }
        if (prompt.includes("ELI5 overview")) {
          narrativeCalls += 1;
          return JSON.stringify({ narrative: `Plain-English overview for ${marker}.` });
        }
        return JSON.stringify({ skip: true });
      },
    };

    const { store: dreamStore } = createGraphStore({ dreamModel: fakeDreamModel });
    try {
      await withEnv({ TROVE_DREAM: "1" }, async () => {
        // Dense hub (>= 4 claims) triggers Stage 2 pattern synthesis even when scheduled jobs set pages=false.
        const hub = await remember(
          dreamStore,
          { title: `${marker} checkout hub`, type: "project", summary: `Core ${marker} checkout hub.` },
          context,
        );
        for (let i = 0; i < 4; i += 1) {
          await remember(
            dreamStore,
            {
              title: `${marker} checkout claim ${i}`,
              type: "claim",
              summary: `${marker} checkout invariant #${i} enforced on every commit.`,
              links: [{ toSlug: hub.node.slug, predicate: "part_of" }],
            },
            context,
          );
        }

        const jobs = await dreamStore.jobs({ kind: "dream", limit: 50 });
        const scheduled = jobs.find(
          (job) => job.dedupeKey === "maintenance:dream:__default__" && job.status === "pending",
        );
        assert.ok(scheduled, "TROVE_DREAM=1 must enqueue single-tenant maintenance:dream:__default__");
        assert.equal(scheduled.ownerId, null);
        assert.equal(scheduled.payload.ownerId, null);

        const ranScheduled = await dreamStore.runJob({ jobId: scheduled.id }, context);
        assert.equal(ranScheduled?.status, "succeeded", ranScheduled?.error ?? "scheduled dream job failed");
        const scheduledResult = ranScheduled ? jobResultAs(ranScheduled, "dream") : null;
        assert.ok(scheduledResult, "expected typed dream job result");
        assert.ok(patternCalls > 0, "createGraphStore({ dreamModel }).store.runJob must invoke Stage 2 dreamModel");
        assert.ok(scheduledResult.llmCallsUsed > 0, "expected Stage 2 llmCallsUsed > 0");
        assert.ok(
          scheduledResult.synthesizedPatterns.length >= 1,
          "expected scheduled Stage 2 dream run to synthesize a hub pattern",
        );

        // Explicit pages=true dream job also exercises Stage 2 narrative entity page generation through store.runJob.
        const pageJob = await dreamStore.enqueueJob(
          { kind: "dream", payload: { pages: true, budget: 10 }, priority: 1 },
          context,
        );
        const ranPage = await dreamStore.runJob({ jobId: pageJob.id }, context);
        assert.equal(ranPage?.status, "succeeded", ranPage?.error ?? "pages dream job failed");
        const pageResult = ranPage ? jobResultAs(ranPage, "dream") : null;
        assert.ok(pageResult);
        assert.ok(narrativeCalls > 0, "pages=true dream job via store.runJob must invoke Stage 2 ELI5 narrative generation");
        assert.ok(pageResult.llmCallsUsed > 0);
      });
    } finally {
      await closeStore(dreamStore);
    }
  });

  it("runs as a durable job", async () => {
    const job = await store.enqueueJob({ kind: "dream", payload: { pages: false, budget: 5 }, priority: 1 }, context);
    const ran = await store.runJob({ jobId: job.id }, context);
    assert.equal(ran?.status, "succeeded", ran?.error ?? "dream job failed");
    const result = ran ? jobResultAs(ran, "dream") : null;
    assert.ok(result);
    assert.ok(result.checked <= 5);
  });
});
