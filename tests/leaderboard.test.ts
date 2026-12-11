import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { ingest, remember } from "../src/agentOps.js";
import { formatAgentName, formatMemberName, resolveAgentKey } from "../src/leaderboard.js";
import { closeStore, isolateDatabase, suiteStore } from "./helpers.js";

await isolateDatabase("leaderboard");

describe("leaderboard name formatting", () => {
  it("formats agent handles into crisp human labels and never leaks raw IDs", () => {
    assert.equal(formatAgentName("mcp-claude-code"), "Claude Code");
    assert.equal(formatAgentName("cursor"), "Cursor");
    assert.equal(formatAgentName("codex"), "Codex");
    assert.equal(formatAgentName("mcp-http"), "MCP Agent");
    assert.equal(formatAgentName("user_2abcXYZ123"), "MCP Agent");
    assert.equal(formatAgentName("00000000-0000-4000-8000-000000000101"), "MCP Agent");
  });

  it("formats team member display names cleanly from displayName, email, or handle", () => {
    assert.equal(formatMemberName({ displayName: "Anunay Sinha", email: "a@trove.in" }), "Anunay Sinha");
    assert.equal(formatMemberName({ email: "maya.patel@company.com" }), "Maya Patel");
    assert.equal(formatMemberName({ handle: "user_2xyz999" }), "Team member");
    assert.equal(formatMemberName({ handle: "00000000-0000-4000-8000-000000000101" }), "Team member");
  });

  it("uses interfaceId when actorHandle is an opaque Clerk user ID", () => {
    assert.equal(resolveAgentKey("user_2abcXYZ123", "claude-code"), "claude-code");
    assert.equal(resolveAgentKey("cursor", "mcp-http"), "cursor");
    assert.equal(resolveAgentKey("local-dev", "codex"), "codex");
  });
});

describe("leaderboard aggregation", () => {
  const { store, context, stamp } = suiteStore("leaderboard");

  after(async () => {
    await closeStore(store);
  });

  it("ranks agents by memories saved, recalls, and sources while excluding smoke traffic", async () => {
    const tag = `lb${stamp}`;
    const claudeCtx = { ...context, actorId: "user_2clerkOwner", interfaceId: "claude-code" };
    const cursorCtx = { ...context, actorId: "user_2clerkOwner", interfaceId: "cursor" };
    const smokeCtx = { ...context, actorId: "ci-smoke", interfaceId: "runner-smoke" };

    // Claude Code saves 2 memories + 1 source and gets 2 recalls.
    const noteA = await remember(
      store,
      { title: `Auth policy ${tag}`, type: "decision", summary: "Use short-lived JWTs." },
      claudeCtx,
    );
    await remember(
      store,
      { title: `Retry budget ${tag}`, type: "pattern", summary: "Exponential backoff capped at 30s." },
      claudeCtx,
    );
    await ingest(
      store,
      {
        kind: "markdown_page",
        title: `Runbook ${tag}`,
        uri: `docs/runbook-${tag}.md`,
        contentText: "Service runbook for incident response.",
        metadata: {},
      },
      claudeCtx,
    );
    await store.read({ nodeId: noteA.node.id }, claudeCtx);
    await store.read({ nodeId: noteA.node.id }, claudeCtx);
    await store.flushActivation();

    // Cursor saves 1 memory.
    await remember(
      store,
      { title: `UI tokens ${tag}`, type: "pattern", summary: "Emerald for live, amber for replaced." },
      cursorCtx,
    );

    // Smoke traffic must be excluded completely.
    await remember(
      store,
      { title: `Smoke noise ${tag}`, type: "claim", summary: "Should never appear on leaderboard." },
      smokeCtx,
    );

    const agentBoard = await store.leaderboard(context, { mode: "agents", days: 30, limit: 8 });
    assert.ok(agentBoard.length >= 2, `expected at least 2 agents, got ${JSON.stringify(agentBoard)}`);
    assert.equal(agentBoard[0]?.name, "Claude Code");
    assert.equal(agentBoard[0]?.kind, "agent");
    assert.ok((agentBoard[0]?.memoriesSaved ?? 0) >= 2);
    assert.ok((agentBoard[0]?.sourcesAdded ?? 0) >= 1);
    assert.ok((agentBoard[0]?.recalls ?? 0) >= 2);
    assert.ok((agentBoard[0]?.activeDays ?? 0) >= 1);
    assert.ok(agentBoard.some((entry) => entry.name === "Cursor" && entry.memoriesSaved >= 1));
    assert.ok(
      agentBoard.every((entry) => !entry.name.toLowerCase().includes("smoke") && !entry.name.startsWith("user_")),
      `unexpected actor leaked into leaderboard: ${JSON.stringify(agentBoard)}`,
    );
  });

  it("ranks team contributors cleanly without leaking opaque IDs", async () => {
    const tag = `team${stamp}`;
    const aliceCtx = { ...context, actorId: "alice", interfaceId: "mcp-http" };
    const bobCtx = { ...context, actorId: "bob", interfaceId: "mcp-http" };

    await remember(
      store,
      { title: `Team SLA ${tag}`, type: "decision", summary: "P95 latency stays under 200ms." },
      aliceCtx,
    );
    await remember(
      store,
      { title: `Release cadence ${tag}`, type: "pattern", summary: "Ship small PRs daily." },
      aliceCtx,
    );
    await remember(
      store,
      { title: `On-call handoff ${tag}`, type: "pattern", summary: "Rotate every Monday morning." },
      bobCtx,
    );

    const teamBoard = await store.leaderboard(context, { mode: "team", days: 30, limit: 8 });
    const alice = teamBoard.find((entry) => entry.name === "Alice");
    const bob = teamBoard.find((entry) => entry.name === "Bob");
    assert.ok(alice, `expected Alice in team leaderboard, got ${JSON.stringify(teamBoard)}`);
    assert.ok(bob, `expected Bob in team leaderboard, got ${JSON.stringify(teamBoard)}`);
    assert.equal(alice.kind, "member");
    assert.ok(alice.memoriesSaved >= 2);
    assert.ok(bob.memoriesSaved >= 1);
    assert.ok(
      teamBoard.indexOf(alice) < teamBoard.indexOf(bob),
      "expected Alice (2 saves) to outrank Bob (1 save)",
    );
  });
});
