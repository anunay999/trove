import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { createGraphStore } from "../src/createStore.js";
import type { GraphStore } from "../src/graphCore.js";
import { UserStore } from "../src/users.js";
import { remember } from "../src/agentOps.js";
import type { RememberInput } from "../src/contracts.js";
import { LINK_AUDIT_SQL } from "../src/linkAudit.js";
import { closeStore, isolateDatabase } from "./helpers.js";

const databaseUrl = process.env.TROVE_STORE === "memory" ? undefined : process.env.DATABASE_URL;
if (databaseUrl) await isolateDatabase("link-audit");

describe("link audit classifies every mis-scoped shape", { skip: databaseUrl ? false : "requires a Postgres DATABASE_URL" }, () => {
  const stamp = Date.now();
  let store: GraphStore;
  let users: UserStore;
  let pool: pg.Pool;
  const edges: Record<string, string> = {};

  before(async () => {
    store = createGraphStore().store;
    users = new UserStore({ connectionString: process.env.DATABASE_URL! });
    pool = new pg.Pool({ connectionString: process.env.DATABASE_URL! });
    const org = { clerkOrgId: `org_la_${stamp}`, name: "la", role: "member" as const };
    const aliceId = (await users.ensureUser({ clerkUserId: `la-alice-${stamp}` })).id;
    const bobId = (await users.ensureUser({ clerkUserId: `la-bob-${stamp}` })).id;
    await users.joinOrg(aliceId, org);
    await users.joinOrg(bobId, org);
    const a = await users.spacesFor(aliceId);
    const b = await users.spacesFor(bobId);
    const team = a.sharedOwnerIds[0]!;
    const alice = { actorId: "la-alice", interfaceId: "t", requestId: `a-${stamp}`, ownerId: a.ownerId, sharedOwnerIds: a.sharedOwnerIds };
    const note = async (title: string, space: "mine" | "team", links: RememberInput["links"] = []) =>
      (await remember(store, { title: `${title} ${stamp}`, summary: "audit fixture", space, links } as RememberInput, alice)).node;
    const teamHub = await note("Team hub", "team");
    const teamLeaf = await note("Team leaf", "team");
    const mine = await note("My draft", "mine");
    const raw = async (key: string, from: string, to: string, owner: string): Promise<void> => {
      edges[key] = randomUUID();
      await pool.query(
        "insert into edge (id, from_node_id, to_node_id, predicate, valid_from, owner_id) values ($1, $2, $3, $4, now(), $5)",
        [edges[key], from, to, `audit_${key}`, owner],
      );
    };

    // Shapes the API no longer makes, written the way older code could have.
    await raw("team_edge_private_end", teamHub.id, mine.id, team);
    await raw("outside_owner_view", teamLeaf.id, mine.id, b.ownerId);
    await raw("private_edge_team_ends", teamHub.id, teamLeaf.id, a.ownerId);
    const doomed = await note("Doomed", "team");
    await raw("dangling", teamHub.id, doomed.id, team);
    await pool.query("update node set deleted_at = now() where id = $1", [doomed.id]);
    // Correct shapes the audit must leave alone.
    await raw("ok_team", teamHub.id, teamLeaf.id, team);
    await raw("ok_private_to_team", mine.id, teamHub.id, a.ownerId);
  });

  after(async () => {
    if (pool) await pool.end();
    if (users) await users.close();
    if (store) await closeStore(store);
  });

  it("names each shape and its repair, and leaves correct links alone", async () => {
    const rows = (await pool.query(LINK_AUDIT_SQL)).rows as Array<{ id: string; category: string; repair: string }>;
    const byId = new Map(rows.map((row) => [row.id, row]));
    for (const key of ["team_edge_private_end", "outside_owner_view", "private_edge_team_ends", "dangling"]) {
      assert.equal(byId.get(edges[key]!)?.category, key, `edge ${key} was classified as ${byId.get(edges[key]!)?.category}`);
      assert.ok(byId.get(edges[key]!)?.repair, `edge ${key} has no repair`);
    }
    assert.equal(byId.has(edges.ok_team!), false, "a team edge between team notes is fine");
    assert.equal(byId.has(edges.ok_private_to_team!), false, "a private edge from a private note to a team note is fine");
  });
});
