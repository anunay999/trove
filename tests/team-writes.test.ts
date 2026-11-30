import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { createGraphStore } from "../src/createStore.js";
import { UserStore } from "../src/users.js";
import type { GraphStore } from "../src/graphCore.js";
import { TeamSpaceError, contextForSpace, looksLikeCredential } from "../src/spaces.js";
import { exportGraphSpaces, forget, ingest, lintSpaces, remember } from "../src/agentOps.js";
import { createViewInputSchema, SPACE_RULES, type RememberInput } from "../src/contracts.js";
import { closeStore, isolateDatabase } from "./helpers.js";

await isolateDatabase("team-writes");
const databaseUrl = process.env.DATABASE_URL;

describe("credential check on team writes", () => {
  const blocked = [
    // Shapes seen in real notes; every value here is fake.
    "postgresql://readonly.abc123:Zx81QWERtyuiop12AsdfGhjk@db.example.com:6432/app",
    "| password | `Zx81QWERtyuiop12AsdfGhjk` |",
    'APP_ENCRYPTION_KEY_B64="Qm9ndXNLZXlGb3JUZXN0c09ubHkxMjM0NTY3ODkwYWI="',
    "export OPENAI_API_KEY=sk-proj-abcdefghijklmnop1234567890",
    "token: ghp_abcdefghijklmnopqrstuvwxyz0123456789",
    "-----BEGIN OPENSSH PRIVATE KEY-----",
    "AKIAABCDEFGHIJKLMNOP",
  ];
  const allowed = [
    "postgresql://postgres:postgres@localhost:5432/main_o200",
    "docker exec -e PGPASSWORD=postgres space-db psql -U postgres",
    "remote_user='directory_user', remote_password='<password>'",
    "Rotate the API key monthly; the token budget is 8000.",
    "postgres://user:${DB_PASSWORD}@db.internal/app",
    "tokenBudget: 8000, maxSemanticDistance: 0.5",
  ];
  for (const text of blocked) it(`blocks ${text.slice(0, 40)}`, () => assert.equal(looksLikeCredential(text), true));
  for (const text of allowed) it(`allows ${text.slice(0, 40)}`, () => assert.equal(looksLikeCredential(text), false));
});

describe("choosing the space for a write", () => {
  const base = { actorId: "a", interfaceId: "t", requestId: "r", ownerId: "private-1" };
  const inTeam = { ...base, sharedOwnerIds: ["team-1"] };

  it("makes a team member choose, and the refusal states the rule", () => {
    assert.throws(
      () => contextForSpace(undefined, inTeam, "fact"),
      (error: unknown) => error instanceof TeamSpaceError && error.code === "space_required" && error.message.includes(SPACE_RULES),
    );
  });
  it("writes to the team when asked", () => {
    assert.equal(contextForSpace("team", inTeam, "fact")?.ownerId, "team-1");
  });
  it("defaults to the private space without a team", () => {
    assert.equal(contextForSpace(undefined, base, "fact")?.ownerId, "private-1");
  });
  it("keeps team reads on a private write", () => {
    const context = contextForSpace("mine", inTeam, "fact");
    assert.equal(context?.ownerId, "private-1");
    assert.deepEqual(context?.sharedOwnerIds, ["team-1"]);
  });
  it("refuses an explicit team write with no team", () => {
    assert.throws(() => contextForSpace("team", base, "fact"), (error: unknown) => error instanceof TeamSpaceError && error.code === "no_team");
  });
  it("refuses a credential in every space, the private one included", () => {
    const secret = "password = Zx81QWERtyuiop12AsdfGhjk";
    assert.throws(() => contextForSpace("team", inTeam, secret), (error: unknown) => error instanceof TeamSpaceError && error.code === "credential_in_team_write");
    assert.throws(() => contextForSpace("mine", inTeam, secret), (error: unknown) => error instanceof TeamSpaceError && error.code === "secret_in_write");
    assert.throws(() => contextForSpace(undefined, base, secret), (error: unknown) => error instanceof TeamSpaceError && error.code === "secret_in_write");
  });
});

describe("team writes through remember and ingest", { skip: databaseUrl ? false : "requires a Postgres DATABASE_URL" }, () => {
  const stamp = Date.now();
  const MARK = `TEAMWRITE${stamp}`;
  let store: GraphStore;
  let users: UserStore;
  let pool: pg.Pool;
  let alice: { actorId: string; interfaceId: string; requestId: string; ownerId: string; sharedOwnerIds: string[] };
  let bob: typeof alice;
  let teamId: string;

  before(async () => {
    store = createGraphStore().store;
    users = new UserStore({ connectionString: databaseUrl! });
    pool = new pg.Pool({ connectionString: databaseUrl! });
    const org = { clerkOrgId: `org_tw_${stamp}`, name: "tw", role: "member" as const };
    const aliceId = (await users.ensureUser({ clerkUserId: `tw-alice-${stamp}` })).id;
    const bobId = (await users.ensureUser({ clerkUserId: `tw-bob-${stamp}` })).id;
    await users.joinOrg(aliceId, org);
    await users.joinOrg(bobId, org);
    const a = await users.spacesFor(aliceId);
    const b = await users.spacesFor(bobId);
    teamId = a.sharedOwnerIds[0]!;
    alice = { actorId: "tw-alice", interfaceId: "t", requestId: `a-${stamp}`, ownerId: a.ownerId, sharedOwnerIds: a.sharedOwnerIds };
    bob = { actorId: "tw-bob", interfaceId: "t", requestId: `b-${stamp}`, ownerId: b.ownerId, sharedOwnerIds: b.sharedOwnerIds };
  });

  after(async () => {
    if (pool) await pool.end();
    if (users) await users.close();
    if (store) await closeStore(store);
  });

  const ownerOf = async (nodeId: string) => String((await pool.query("select owner_id from node where id = $1", [nodeId])).rows[0].owner_id);

  it("a team write lands in the team, and a teammate recalls it", async () => {
    const result = await remember(store, { title: `Webhook retries ${MARK}`, summary: `Stripe retries carry the same event id ${MARK}.`, space: "team" } as RememberInput, alice);
    assert.equal(await ownerOf(result.node.id), teamId);
    const recall = await store.recall({ query: `stripe retries event id ${MARK}`, tokenBudget: 2000 }, bob);
    assert.ok(recall.atoms.some((atom) => atom.node.id === result.node.id), "teammate did not recall the team note");
  });

  it("a teammate's remember with the same title revises the team note", async () => {
    const title = `Deploy freeze ${MARK}`;
    const first = await remember(store, { title, summary: "No deploys after Friday noon.", space: "team" } as RememberInput, alice);
    const second = await remember(store, { title, summary: "No deploys after Friday 2pm.", space: "team" } as RememberInput, bob);
    assert.equal(second.node.id, first.node.id, "a teammate made a second team note instead of revising");
  });

  it("a team note can link by slug to the writer's private note, and only the writer sees that link", async () => {
    const mine = await remember(store, { title: `My runbook draft ${MARK}`, summary: "Alice's own notes.", space: "mine" } as RememberInput, alice);
    const hub = await remember(store, { title: `Payments hub ${MARK}`, summary: "Team hub.", space: "team" } as RememberInput, alice);
    const note = await remember(store, {
      title: `Payments retries ${MARK}`,
      summary: "Retries back off for an hour.",
      space: "team",
      links: [{ toSlug: mine.node.slug, predicate: "relates_to" }, { toSlug: hub.node.slug, predicate: "part_of" }],
    } as RememberInput, alice);
    assert.equal(note.complete, true, JSON.stringify(note.linkRejected));
    assert.deepEqual(note.linkedPrivately, [{ toSlug: mine.node.slug, predicate: "relates_to" }]);

    const edges = await pool.query(
      "select to_node_id, owner_id from edge where from_node_id = $1 and deleted_at is null and expired_at is null order by predicate",
      [note.node.id],
    );
    assert.deepEqual(
      edges.rows.map((row) => [String(row.to_node_id), String(row.owner_id)]),
      [[hub.node.id, teamId], [mine.node.id, alice.ownerId]],
      "the team-to-team link is the team's; the link to a private note is the writer's own",
    );
    const aliceView = await store.neighborhood({ nodeId: note.node.id, depth: 1, includeExpired: false }, alice);
    const bobView = await store.neighborhood({ nodeId: note.node.id, depth: 1, includeExpired: false }, bob);
    assert.ok(aliceView.nodes.some((node) => node.id === mine.node.id), "the writer sees their private link");
    assert.ok(!bobView.nodes.some((node) => node.id === mine.node.id), "a teammate never sees the private end");
    assert.ok(bobView.nodes.some((node) => node.id === hub.node.id), "a teammate sees the team link");
  });

  it("space mine keeps the note private", async () => {
    const result = await remember(store, { title: `My editor setup ${MARK}`, summary: "I use vim keys.", space: "mine" } as RememberInput, alice);
    assert.equal(await ownerOf(result.node.id), alice.ownerId);
    const recall = await store.recall({ query: `editor setup vim ${MARK}`, tokenBudget: 2000 }, bob);
    assert.ok(!recall.atoms.some((atom) => atom.node.id === result.node.id), "a private note reached a teammate");
  });

  it("a teammate's private edge between team notes stays out of a view", async () => {
    const first = await remember(store, { title: `Billing service ${MARK}`, summary: "Owns invoices.", space: "team" } as RememberInput, alice);
    const second = await remember(store, { title: `Invoice queue ${MARK}`, summary: "Feeds billing.", space: "team" } as RememberInput, alice);
    const privateEdge = await store.link({ fromNodeId: second.node.id, toSlug: first.node.slug, predicate: "bob_thinks", weight: 1 }, bob);
    assert.ok(privateEdge, "bob can link two notes he can see");
    const view = await store.createView(createViewInputSchema.parse({ title: `Billing view ${MARK}`, query: `billing invoice ${MARK}` }), alice);
    assert.ok(view.nodes.some((node) => node.id === first.node.id) && view.nodes.some((node) => node.id === second.node.id), "the view holds both team notes");
    assert.ok(!view.edges.some((edge) => edge.id === privateEdge.id), "bob's private edge reached alice's view");
  });

  it("a credential never reaches the team, through remember or ingest", async () => {
    const secret = `connect with postgresql://ro.user:Zx81QWERtyuiop12AsdfGhjk@db.example.com:6432/app ${MARK}`;
    await assert.rejects(remember(store, { title: `Prod DB ${MARK}`, summary: secret, space: "team" } as RememberInput, alice), TeamSpaceError);
    await assert.rejects(ingest(store, { kind: "paste", title: `Creds ${MARK}`, contentText: secret, metadata: {}, space: "team" }, alice), TeamSpaceError);
    const leaked = await pool.query("select count(*)::int as n from node where owner_id = $1 and title like $2", [teamId, `Prod DB ${MARK}%`]);
    assert.equal(leaked.rows[0].n, 0);
  });

  it("a teammate's forget retires a team note, and the link they made to it", async () => {
    const old = await remember(store, { title: `Retry budget old ${MARK}`, summary: "Retry three times.", space: "team" } as RememberInput, alice);
    const canonical = await remember(store, { title: `Retry budget ${MARK}`, summary: "Retry five times.", space: "team" } as RememberInput, alice);
    // connect has no space: bob's supersede link lives in bob's private space.
    const link = await store.link({ fromNodeId: canonical.node.id, toNodeId: old.node.id, predicate: "supersedes", weight: 1 }, bob);
    assert.ok(link, "bob could not link the two team notes");
    const result = await forget(store, { slugs: [old.node.slug] }, bob);
    assert.equal(result.tombstoned, 1, "the team note was not tombstoned");
    assert.equal(result.skipped, undefined);
    assert.equal(await store.read({ nodeId: old.node.id }, alice), null, "the retired note is still readable");
    const edge = await pool.query("select expired_at from edge where id = $1", [link.id]);
    assert.notEqual(edge.rows[0].expired_at, null, "bob's link to the retired note stayed active");
  });

  it("lint and the graph snapshot see the team's notes, tagged by space", async () => {
    const note = await remember(store, { title: `Lint sees team ${MARK}`, summary: "Orphan on purpose.", space: "team" } as RememberInput, alice);
    const report = await lintSpaces(store, bob);
    assert.ok(report.spaces, "a team member's lint has no per-space counts");
    assert.ok(report.spaces.team.nodes > 0, "lint counted no team notes");
    assert.ok(report.findings.some((finding) => finding.entityId === note.node.id && finding.space === "team"), "team orphan missing from lint");
    const graph = await exportGraphSpaces(store, bob);
    assert.ok(graph.nodes.some((node) => node.id === note.node.id), "graph snapshot is missing the team note");
    assert.ok(graph.teamNodeIds?.includes(note.node.id));
  });
});
