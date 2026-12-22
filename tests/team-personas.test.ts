import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import type pg from "pg";
import type { Client as McpClient, StreamableHTTPClientTransport as McpHttpTransport } from "@modelcontextprotocol/client";
import type { UserStore } from "../src/users.js";
import type { GraphStore } from "../src/graphCore.js";

/**
 * Teams end to end: a real server, real API keys, one persona per row of the
 * access table. Joining a team is done the way a dashboard session does it
 * (UserStore.joinOrg); everything after that goes over HTTP or MCP.
 */
process.env.TROVE_EMBEDDING_PROVIDER = "fake";
const hasPg = Boolean(process.env.DATABASE_URL) && process.env.TROVE_STORE !== "memory";
if (hasPg) {
  const { isolateDatabase } = await import("./helpers.js");
  await isolateDatabase("team_personas");
}
const databaseUrl = hasPg ? process.env.DATABASE_URL : undefined;

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = createServer().listen(0, () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}

describe("team personas over HTTP and MCP", { skip: databaseUrl ? false : "requires a Postgres DATABASE_URL" }, () => {
  const stamp = Date.now();
  const MARK = `PERSONA${stamp}`;
  let server: ChildProcess;
  let baseUrl = "";
  let users: UserStore;
  let pool: pg.Pool;
  let store: GraphStore;
  let Client!: typeof McpClient;
  let StreamableHTTPClientTransport!: typeof McpHttpTransport;
  let closeStoreFn!: (target: GraphStore) => Promise<void>;
  const keys: Record<string, string> = {};
  const ids: Record<string, string> = {};
  const acme = { clerkOrgId: `org_acme_${stamp}`, name: "acme" };
  const globex = { clerkOrgId: `org_globex_${stamp}`, name: "globex" };

  async function call(persona: string, path: string, body: unknown): Promise<{ status: number; json: any }> {
    const response = await fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${keys[persona]}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: response.status, json: await response.json().catch(() => null) };
  }
  const recallIds = async (persona: string, query: string) =>
    ((await call(persona, "/v1/recall", { query, tokenBudget: 4000 })).json.atoms as Array<{ node: { id: string } }>).map((a) => a.node.id);

  before(async () => {
    const [
      { default: pgMod },
      mcpClient,
      { UserStore: UserStoreCtor },
      { createGraphStore },
      { closeStore },
    ] = await Promise.all([
      import("pg"),
      import("@modelcontextprotocol/client"),
      import("../src/users.js"),
      import("../src/createStore.js"),
      import("./helpers.js"),
    ]);
    Client = mcpClient.Client;
    StreamableHTTPClientTransport = mcpClient.StreamableHTTPClientTransport;
    closeStoreFn = closeStore;

    users = new UserStoreCtor({ connectionString: databaseUrl! });
    pool = new pgMod.Pool({ connectionString: databaseUrl! });
    store = createGraphStore().store;

    // sam: solo, no team. alice (admin) + bob: Acme. carol: Globex. dave: Acme, then removed.
    // eve: in both teams, Globex active.
    for (const persona of ["sam", "alice", "bob", "carol", "dave", "eve"]) {
      const user = await users.ensureUser({ clerkUserId: `persona-${persona}-${stamp}` });
      await users.setUserStatus(user.clerkUserId, "active", user.id);
      ids[persona] = user.id;
      keys[persona] = (await users.createApiKey(user.id, { name: persona, scopes: ["graph:read", "graph:write"] })).secret;
    }
    await users.joinOrg(ids.alice!, { ...acme, role: "admin" });
    await users.joinOrg(ids.bob!, { ...acme, role: "member" });
    await users.joinOrg(ids.dave!, { ...acme, role: "member" });
    await users.joinOrg(ids.carol!, { ...globex, role: "member" });
    await users.joinOrg(ids.eve!, { ...acme, role: "member" });
    await users.joinOrg(ids.eve!, { ...globex, role: "member" });

    const port = await freePort();
    baseUrl = `http://127.0.0.1:${port}`;
    server = spawn(process.execPath, ["--import", "tsx", "src/server.ts", "--no-autorun-jobs"], {
      cwd: new URL("..", import.meta.url).pathname,
      env: {
        ...process.env,
        PORT: String(port),
        DATABASE_URL: databaseUrl,
        TROVE_SERVICE_TOKENS: `svc-${stamp}|svc|graph:read`,
        TROVE_EMBEDDING_PROVIDER: "fake",
        CLERK_SECRET_KEY: "",
        CLERK_PUBLISHABLE_KEY: "",
        OPENAI_API_KEY: "",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("server did not start")), 30_000);
      server.stdout!.on("data", (chunk: Buffer) => {
        if (chunk.toString().includes("Trove listening")) {
          clearTimeout(timer);
          resolve();
        }
      });
      server.once("exit", (code) => reject(new Error(`server exited ${code}`)));
    });
  });

  after(async () => {
    server?.kill("SIGTERM");
    if (pool) await pool.end();
    if (users) await users.close();
    if (store && closeStoreFn) await closeStoreFn(store);
  });

  let teamNoteId = "";
  let teamSpaceId = "";

  it("alice's team write goes to Acme's team space", async () => {
    const result = await call("alice", "/v1/remember", { title: `Webhook retries ${MARK}`, summary: `Stripe retries reuse the event id ${MARK}.`, space: "team" });
    assert.equal(result.status, 201, JSON.stringify(result.json));
    teamNoteId = result.json.node.id;
    const owner = await pool.query("select n.owner_id, s.kind from node n join space s on s.id = n.owner_id where n.id = $1", [teamNoteId]);
    assert.equal(owner.rows[0].kind, "shared");
    teamSpaceId = String(owner.rows[0].owner_id);
  });

  it("bob (same team) recalls, reads and greps it; outsiders get nothing", async () => {
    assert.ok((await recallIds("bob", `stripe retries event id ${MARK}`)).includes(teamNoteId), "bob missed the team note");
    assert.equal((await call("bob", "/v1/read", { nodeId: teamNoteId })).status, 200);
    for (const outsider of ["sam", "carol", "eve"]) {
      assert.ok(!(await recallIds(outsider, `stripe retries event id ${MARK}`)).includes(teamNoteId), `${outsider} recalled Acme's note`);
      assert.equal((await call(outsider, "/v1/read", { nodeId: teamNoteId })).status, 404, `${outsider} read Acme's note by id`);
      const grep = await call(outsider, "/v1/grep", { pattern: MARK, scope: "all", limit: 50 });
      assert.equal(grep.json.matches.length, 0, `${outsider} grepped Acme's note`);
    }
  });

  it("semantic search finds the team note for a teammate and never for another team", async () => {
    for (let i = 0; i < 50 && (await store.runJob({})); i++);
    const vectors = await pool.query("select count(*)::int as n from embedding where tenant_id = $1", [teamSpaceId]);
    assert.ok(vectors.rows[0].n > 0, "the team note was never embedded under the team space");
    // Same text as the summary, so the fake embedder puts it at distance 0: a leak would rank first.
    const exact = `Stripe retries reuse the event id ${MARK}.`;
    assert.ok((await recallIds("bob", exact)).includes(teamNoteId));
    assert.ok(!(await recallIds("carol", exact)).includes(teamNoteId), "carol got Acme's note through the vector index");
  });

  it("bob revising the same title updates the one team note", async () => {
    const result = await call("bob", "/v1/remember", { space: "team", title: `Webhook retries ${MARK}`, summary: `Retries reuse the event id; dedupe on it ${MARK}.` });
    assert.equal(result.json.node.id, teamNoteId);
    const read = await call("alice", "/v1/read", { nodeId: teamNoteId });
    assert.match(read.json.node.summary, /dedupe on it/);
  });

  it("a private note stays with its writer", async () => {
    const result = await call("alice", "/v1/remember", { title: `My shell aliases ${MARK}`, summary: "gs is git status.", space: "mine" });
    assert.equal(result.status, 201);
    assert.ok((await recallIds("alice", `shell aliases ${MARK}`)).includes(result.json.node.id));
    assert.ok(!(await recallIds("bob", `shell aliases ${MARK}`)).includes(result.json.node.id), "bob saw alice's private note");
  });

  it("an ingest goes to the team and its source text is searchable by teammates only", async () => {
    const result = await call("alice", "/v1/ingest", { space: "team", kind: "paste", title: `Incident notes ${MARK}`, contentText: `The queue stalled at 09:14; root cause was a lock held across an HTTP call ${MARK}.` });
    assert.equal(result.status, 201, JSON.stringify(result.json));
    const bob = await call("bob", "/v1/grep", { pattern: `lock held across an HTTP call ${MARK}`, scope: "sources", limit: 10 });
    assert.ok(bob.json.matches.length > 0, "bob could not find the team source");
    const carol = await call("carol", "/v1/grep", { pattern: `lock held across an HTTP call ${MARK}`, scope: "sources", limit: 10 });
    assert.equal(carol.json.matches.length, 0);
  });

  it("a solo user writes privately by default and is told why a team write fails", async () => {
    const mine = await call("sam", "/v1/remember", { title: `Solo note ${MARK}`, summary: "Personal tenant only." });
    assert.equal(mine.status, 201);
    const owner = await pool.query("select owner_id from node where id = $1", [mine.json.node.id]);
    assert.equal(String(owner.rows[0].owner_id), ids.sam, "a solo user's note left their personal space");
    const team = await call("sam", "/v1/remember", { title: `Team note ${MARK}`, summary: "x", space: "team" });
    assert.equal(team.status, 400);
    assert.equal(team.json.error, "no_team");
  });

  it("a credential is refused for the team and nothing is stored", async () => {
    const result = await call("bob", "/v1/remember", { space: "team", title: `Prod DB ${MARK}`, summary: "postgresql://ro.user:Zx81QWERtyuiop12AsdfGhjk@db.example.com:6432/app" });
    assert.equal(result.status, 400);
    assert.equal(result.json.error, "credential_in_team_write");
    const stored = await pool.query("select count(*)::int as n from node where title = $1", [`Prod DB ${MARK}`]);
    assert.equal(stored.rows[0].n, 0);
  });

  it("a removed member loses the team and their writes go back to personal", async () => {
    assert.ok((await recallIds("dave", `stripe retries event id ${MARK}`)).includes(teamNoteId), "dave should see it while a member");
    await users.removeMembership(ids.dave!, acme.clerkOrgId);
    assert.ok(!(await recallIds("dave", `stripe retries event id ${MARK}`)).includes(teamNoteId), "a removed member still sees the team");
    const write = await call("dave", "/v1/remember", { title: `After leaving ${MARK}`, summary: "Written after removal." });
    const owner = await pool.query("select owner_id from node where id = $1", [write.json.node.id]);
    assert.equal(String(owner.rows[0].owner_id), ids.dave);
  });

  it("a member of two teams sees the one their dashboard has active", async () => {
    assert.ok(!(await recallIds("eve", `stripe retries event id ${MARK}`)).includes(teamNoteId));
    await users.joinOrg(ids.eve!, { ...acme, role: "member" });
    assert.ok((await recallIds("eve", `stripe retries event id ${MARK}`)).includes(teamNoteId), "switching eve to Acme did not show Acme's notes");
  });

  it("the MCP connector path behaves the same as HTTP", async () => {
    const client = new Client({ name: "persona-mcp", version: "0.1.0" });
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${keys.bob}` } },
    });
    await client.connect(transport);
    try {
      const result = await client.request({ method: "tools/call", params: { name: "remember", arguments: { space: "team", title: `Via MCP ${MARK}`, summary: `Written through the connector ${MARK}.` } } });
      const text = (result.content as Array<{ text: string }>)[0]!.text;
      const nodeId = JSON.parse(text).node.id as string;
      const owner = await pool.query("select owner_id from node where id = $1", [nodeId]);
      assert.equal(String(owner.rows[0].owner_id), teamSpaceId, "an MCP write did not land in the team");
      const carol = await call("carol", "/v1/read", { nodeId });
      assert.equal(carol.status, 404);
    } finally {
      await transport.close();
    }
  });

  let sharedSlug = "";

  it("a member shares an old private note, and only then do teammates see it, vectors included", async () => {
    const note = await call("bob", "/v1/remember", { title: `Release checklist ${MARK}`, summary: `Tag, wait for CI, then promote ${MARK}.`, space: "mine" });
    sharedSlug = note.json.node.slug;
    for (let i = 0; i < 50 && (await store.runJob({})); i++);
    assert.ok(!(await recallIds("alice", `release checklist ${MARK}`)).includes(note.json.node.id), "alice saw it before it was shared");
    const listed = await call("bob", "/v1/shareable", { limit: 200 });
    assert.ok(listed.json.notes.some((n: { slug: string }) => n.slug === sharedSlug), "shareable did not list bob's private note");
    const shared = await call("bob", "/v1/share", { slugs: [sharedSlug] });
    assert.equal(shared.status, 200, JSON.stringify(shared.json));
    assert.deepEqual(shared.json.moved.map((m: { slug: string }) => m.slug), [sharedSlug]);
    assert.ok((await recallIds("alice", `Tag, wait for CI, then promote ${MARK}.`)).includes(note.json.node.id), "alice cannot recall the shared note");
    assert.ok(!(await recallIds("carol", `Tag, wait for CI, then promote ${MARK}.`)).includes(note.json.node.id), "another team saw the shared note");
    const vectors = await pool.query(
      `select count(*)::int n, count(*) filter (where tenant_id = $2)::int team from embedding
       where (owner_table = 'node' and owner_id = $1) or (owner_table = 'node_revision' and owner_id in (select id from node_revision where node_id = $1))`,
      [note.json.node.id, teamSpaceId],
    );
    assert.ok(vectors.rows[0].n > 0 && vectors.rows[0].n === vectors.rows[0].team, "the note's vectors did not move to the team");
  });

  it("a note that looks like a credential is not shared", async () => {
    const dsn = "postgresql://ro.user:Zx81QWERtyuiop12AsdfGhjk@db.example.com:6432/app";
    // remember refuses it now, in every space.
    const refused = await call("bob", "/v1/remember", { title: `Staging DB ${MARK}`, summary: dsn, space: "mine" });
    assert.equal(refused.status, 400);
    assert.equal(refused.json.error, "secret_in_write");
    // A note saved before that check: straight through the store, as old notes are.
    const bobPrivate = { actorId: "bob-legacy", interfaceId: "test", requestId: `legacy-${MARK}`, ownerId: (await users.spacesFor(ids.bob!)).ownerId };
    const legacy = await store.capture({ title: `Staging DB ${MARK}`, type: "claim", summary: dsn, evidence: [], links: [] }, bobPrivate);
    const listed = await call("bob", "/v1/shareable", { limit: 200 });
    assert.equal(listed.json.notes.find((n: { slug: string }) => n.slug === legacy.slug)?.looksLikeCredential, true);
    const shared = await call("bob", "/v1/share", { slugs: [legacy.slug] });
    assert.equal(shared.json.moved.length, 0);
    assert.match(shared.json.skipped[0].reason, /credential/);
    const owner = await pool.query("select owner_id from node where id = $1", [legacy.id]);
    assert.equal(String(owner.rows[0].owner_id), (await users.spacesFor(ids.bob!)).ownerId);
  });

  it("only the sharer or an admin takes a note back; written-to-team notes have nowhere to go", async () => {
    const byEve = await call("eve", "/v1/unshare", { slugs: [sharedSlug] });
    assert.equal(byEve.json.moved.length, 0);
    assert.match(byEve.json.skipped[0].reason, /only the person who shared it/);
    const teamNative = await call("alice", "/v1/unshare", { nodeIds: [teamNoteId] });
    assert.match(teamNative.json.skipped[0].reason, /written straight to the team/);
    const byBob = await call("bob", "/v1/unshare", { slugs: [sharedSlug] });
    assert.equal(byBob.json.moved.length, 1, JSON.stringify(byBob.json));
    assert.ok(!(await recallIds("alice", `Tag, wait for CI, then promote ${MARK}.`)).includes(byBob.json.moved[0].id), "alice still sees the unshared note");
    const owner = await pool.query("select owner_id, metadata from node where id = $1", [byBob.json.moved[0].id]);
    assert.equal(String(owner.rows[0].owner_id), (await users.spacesFor(ids.bob!)).ownerId);
    assert.equal(owner.rows[0].metadata.sharedFrom, undefined);
  });

  it("sharing without a team says why", async () => {
    const result = await call("sam", "/v1/share", { slugs: ["anything"] });
    assert.equal(result.status, 400);
    assert.equal(result.json.error, "no_team");
  });

  it("an MCP client gets the share tools", async () => {
    const client = new Client({ name: "persona-mcp-share", version: "0.1.0" });
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${keys.bob}` } },
    });
    await client.connect(transport);
    try {
      const tools = (await client.request({ method: "tools/list", params: {} })).tools as Array<{ name: string }>;
      for (const name of ["shareable", "share", "unshare"]) assert.ok(tools.some((tool) => tool.name === name), `missing ${name}`);
      const result = await client.request({ method: "tools/call", params: { name: "shareable", arguments: { limit: 5 } } });
      assert.ok(JSON.parse((result.content as Array<{ text: string }>)[0]!.text).total > 0);
    } finally {
      await transport.close();
    }
  });

  const remember = (persona: string, title: string, summary: string, space: "mine" | "team", extra: Record<string, unknown> = {}) =>
    call(persona, "/v1/remember", { title, summary, space, ...extra });

  it("a team member who names no space is refused and told the rule, over HTTP and MCP", async () => {
    const http = await call("bob", "/v1/remember", { title: `No space ${MARK}`, summary: "Which space?" });
    assert.equal(http.status, 400);
    assert.equal(http.json.error, "space_required");
    assert.match(http.json.message, /Unsure whether a teammate needs it: mine/);
    const client = new Client({ name: "persona-mcp-space", version: "0.1.0" });
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${keys.bob}` } },
    });
    await client.connect(transport);
    try {
      const result = await client.request({ method: "tools/call", params: { name: "remember", arguments: { title: `No space ${MARK}`, summary: "Which space?" } } })
        .catch((error: Error) => ({ isError: true, content: [{ text: error.message }] }));
      assert.equal(result.isError, true);
      assert.match((result.content as Array<{ text: string }>)[0]!.text, /Unsure whether a teammate needs it: mine/);
    } finally {
      await transport.close();
    }
    const saved = await pool.query("select count(*)::int n from node where title = $1", [`No space ${MARK}`]);
    assert.equal(saved.rows[0].n, 0, "a refused write still saved a note");
  });

  it("saving a personal note shows the team note with the same fact, and never a teammate's private one", async () => {
    const summary = `Audit logs are kept for ninety days ${MARK}.`;
    const team = await remember("alice", `Audit log retention policy ${MARK}`, summary, "team");
    const bobs = await remember("bob", `Audit retention window ${MARK}`, summary, "mine");
    assert.equal(bobs.json.space, "mine");
    const hit = bobs.json.similar.find((note: { nodeId: string }) => note.nodeId === team.json.node.id);
    assert.ok(hit, `the team note was not offered: ${JSON.stringify(bobs.json.similar)}`);
    assert.equal(hit.space, "team");
    const alices = await remember("alice", `Audit retention window again ${MARK}`, summary, "mine");
    assert.ok(!alices.json.similar.some((note: { nodeId: string }) => note.nodeId === bobs.json.node.id), "bob's private note reached alice");
    assert.ok(alices.json.similar.some((note: { nodeId: string }) => note.nodeId === team.json.node.id));
  });

  it("the fact is found by meaning when the titles share nothing", async () => {
    const summary = `Every canary rollout pauses ten minutes before promotion ${MARK}.`;
    const team = await remember("alice", `Zebra ${MARK}`, summary, "team");
    for (let i = 0; i < 50 && (await store.runJob({})); i++);
    const bobs = await remember("bob", `Quokka`, summary, "mine");
    const hit = bobs.json.similar.find((note: { nodeId: string }) => note.nodeId === team.json.node.id);
    assert.equal(hit?.match, "meaning", JSON.stringify(bobs.json.similar));
  });

  it("a personal note links to a team note, and only its owner sees the link", async () => {
    const team = await remember("alice", `Canary policy ${MARK}`, `Canaries run ten minutes ${MARK}.`, "team");
    const mine = await remember("bob", `My canary habit ${MARK}`, "I watch the first canary myself.", "mine", { links: [{ toSlug: team.json.node.slug }] });
    assert.equal(mine.json.complete, true, JSON.stringify(mine.json));
    const seenBy = async (persona: string) => JSON.stringify((await call(persona, "/v1/neighborhood", { nodeId: team.json.node.id })).json);
    assert.ok((await seenBy("bob")).includes(mine.json.node.id), "bob lost his own link");
    assert.ok(!(await seenBy("alice")).includes(mine.json.node.id), "bob's private note showed up through the link");
  });

  it("a shared note brings its cited passage along, and unsharing takes it back", async () => {
    const passage = `The nightly export froze because the disk filled up ${MARK}`;
    const source = await call("bob", "/v1/ingest", { kind: "paste", title: `Export postmortem ${MARK}`, contentText: `${passage}. The rest of this document is about something else entirely.`, space: "mine" });
    assert.equal(source.status, 201, JSON.stringify(source.json));
    const note = await remember("bob", `Export froze on a full disk ${MARK}`, `The export froze when the disk filled ${MARK}.`, "mine", { evidence: [{ quote: passage }] });
    assert.equal(note.json.complete, true, JSON.stringify(note.json));
    const evidenceFor = async (persona: string) => JSON.stringify((await call(persona, "/v1/read", { nodeId: note.json.node.id })).json?.node?.evidence ?? null);
    assert.equal((await call("alice", "/v1/read", { nodeId: note.json.node.id })).status, 404);
    const shared = await call("bob", "/v1/share", { slugs: [note.json.node.slug] });
    assert.equal(shared.json.moved.length, 1, JSON.stringify(shared.json));
    const seen = await evidenceFor("alice");
    assert.ok(seen.includes(passage), `alice got the claim without its passage: ${seen}`);
    await call("bob", "/v1/unshare", { slugs: [note.json.node.slug] });
    assert.equal((await call("alice", "/v1/read", { nodeId: note.json.node.id })).status, 404);
    assert.ok((await evidenceFor("bob")).includes(passage), "bob lost his own citation");
  });

  it("a credential in a cited passage blocks sharing", async () => {
    const passage = `connect with postgresql://ro.user:Zx81QWERtyuiop12AsdfGhjk@db.example.com:6432/app ${MARK}`;
    const refused = await call("bob", "/v1/ingest", { kind: "paste", title: `Connection notes ${MARK}`, contentText: `${passage}\nOther text here.`, space: "mine" });
    assert.equal(refused.json.error, "secret_in_write");
    // A source ingested before that check, straight through the store.
    const bobPrivate = { actorId: "bob-legacy", interfaceId: "test", requestId: `legacy-src-${MARK}`, ownerId: (await users.spacesFor(ids.bob!)).ownerId };
    await store.ingest({ kind: "paste", title: `Connection notes ${MARK}`, contentText: `${passage}\nOther text here.`, metadata: {} }, bobPrivate);
    const note = await remember("bob", `Reporting reads the replica ${MARK}`, "Reports use the read replica.", "mine", { evidence: [{ quote: passage }] });
    assert.equal(note.json.complete, true, JSON.stringify(note.json));
    const listed = await call("bob", "/v1/shareable", { limit: 200 });
    assert.equal(listed.json.notes.find((n: { slug: string }) => n.slug === note.json.node.slug).looksLikeCredential, true);
    const shared = await call("bob", "/v1/share", { slugs: [note.json.node.slug] });
    assert.equal(shared.json.moved.length, 0);
    assert.match(shared.json.skipped[0].reason, /credential/);
  });

  it("a declined note stops being proposed and stays with its owner", async () => {
    const note = await remember("bob", `My standup notes ${MARK}`, "Rough thoughts for standup.", "mine");
    const before = await call("bob", "/v1/shareable", { limit: 200 });
    assert.ok(before.json.notes.some((n: { slug: string }) => n.slug === note.json.node.slug));
    const kept = await call("bob", "/v1/share", { slugs: [note.json.node.slug], keepPrivate: true });
    assert.deepEqual(kept.json.keptPrivate.map((n: { slug: string }) => n.slug), [note.json.node.slug]);
    assert.equal(kept.json.moved.length, 0);
    const after = await call("bob", "/v1/shareable", { limit: 200 });
    assert.ok(!after.json.notes.some((n: { slug: string }) => n.slug === note.json.node.slug), "a declined note was proposed again");
    assert.equal(after.json.total, before.json.total - 1);
    assert.equal(String((await pool.query("select owner_id from node where id = $1", [note.json.node.id])).rows[0].owner_id), (await users.spacesFor(ids.bob!)).ownerId);
  });

  it("a private duplicate can be retired in favour of the team note, for its owner only", async () => {
    const summary = `Invoices are generated on the first of the month ${MARK}.`;
    const team = await remember("alice", `Invoice schedule ${MARK}`, summary, "team");
    const mine = await remember("bob", `When invoices go out ${MARK}`, summary, "mine");
    for (let i = 0; i < 50 && (await store.runJob({})); i++);
    const listed = await call("bob", "/v1/shareable", { limit: 200 });
    const entry = listed.json.notes.find((n: { slug: string }) => n.slug === mine.json.node.slug);
    assert.equal(entry.closestTeamNote?.slug, team.json.node.slug, JSON.stringify(entry));
    const link = await call("bob", "/v1/link", { fromNodeId: team.json.node.id, toNodeId: mine.json.node.id, predicate: "supersedes" });
    assert.ok(link.status < 300, JSON.stringify(link.json));
    const bobs = await call("bob", "/v1/recall", { query: `when do invoices go out ${MARK}`, tokenBudget: 4000 });
    assert.match(bobs.json.context, /SUPERSEDED by Invoice schedule/);
    const alices = await call("alice", "/v1/recall", { query: `when do invoices go out ${MARK}`, tokenBudget: 4000 });
    assert.doesNotMatch(alices.json.context, /SUPERSEDED/);
    assert.ok(!JSON.stringify(alices.json).includes(mine.json.node.id), "bob's private note reached alice through the link");
  });

  it("over MCP, a member inspects the team policy and only a team admin changes it", async () => {
    const configure = async (persona: string, args: Record<string, unknown>) => {
      const client = new Client({ name: "persona-mcp-policy", version: "0.1.0" });
      await client.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${keys[persona]}` } },
      }));
      try {
        const result = await client.request({ method: "tools/call", params: { name: "configure_policy", arguments: { space: "team", ...args } } });
        return JSON.parse((result.content as Array<{ text: string }>)[0]!.text);
      } finally {
        await client.close();
      }
    };
    assert.equal((await configure("alice", { policy: { rules: ["Ship behind a flag."] } })).error, undefined);
    assert.equal((await configure("bob", { policy: { enforcement: "nudge" }, mode: "replace" })).error, "team_admin_required");
    assert.equal((await configure("bob", { dismissProposalId: "any" })).error, "team_admin_required");
    assert.deepEqual((await configure("bob", {})).policy, { rules: ["Ship behind a flag."] });
  });

  it("sharing follows a strict team policy, and a nudge policy lets the same note through", async () => {
    const setPolicy = async (policy: object) => {
      const response = await fetch(`${baseUrl}/v1/policy?scope=team`, {
        method: "PUT",
        headers: { authorization: `Bearer ${keys.alice}`, "content-type": "application/json" },
        body: JSON.stringify({ mode: "replace", policy }),
      });
      assert.equal(response.status, 200);
    };
    const save = async (title: string, extra: object = {}) =>
      (await call("bob", "/v1/remember", { title: `${title} ${MARK}`, summary: `${title} is the rule ${MARK}.`, space: "mine", ...extra })).json.node.slug as string;
    const share = async (slug: string, extra: object = {}) => (await call("bob", "/v1/share", { slugs: [slug], ...extra })).json;

    const passage = `Refunds close after thirty days ${MARK}`;
    await call("bob", "/v1/ingest", { kind: "paste", title: `Refund doc ${MARK}`, contentText: `${passage}.`, space: "mine" });
    const uncited = await save("Uncited refund window");
    const cited = await save("Cited refund window", { evidence: [{ quote: passage }] });
    const oddKind = await save("Odd kind refund window", { kind: "scribble", inferred: true });

    await setPolicy({ enforcement: "strict", kinds: { lesson: { baseType: "pattern" } } });
    try {
      const refused = await share(uncited);
      assert.equal(refused.moved.length, 0, "an uncited note got past the strict team policy");
      assert.match(refused.skipped[0].reason, /team policy is strict.*inferred: true/);
      assert.match((await share(oddKind, { inferred: true })).skipped[0].reason, /Unknown kind "scribble"/);
      assert.equal((await share(cited)).moved.length, 1);
      assert.equal((await share(uncited, { inferred: true })).moved.length, 1);
    } finally {
      await setPolicy({ enforcement: "nudge" });
    }
    assert.equal((await share(oddKind)).moved.length, 1);
  });

  it("recall says which space each note is in, only while a team is active", async () => {
    const summary = `Staging resets every Sunday night ${MARK}.`;
    const team = await remember("alice", `Staging reset ${MARK}`, summary, "team");
    const mine = await remember("bob", `Staging Sundays ${MARK}`, summary, "mine");
    for (let i = 0; i < 50 && (await store.runJob({})); i++);
    const recall = await call("bob", "/v1/recall", { query: `staging resets sunday ${MARK}`, tokenBudget: 4000 });
    const spaceOf = (id: string) => recall.json.atoms.find((atom: { node: { id: string } }) => atom.node.id === id)?.space;
    assert.equal(spaceOf(team.json.node.id), "team");
    assert.equal(spaceOf(mine.json.node.id), "mine");
    assert.match(recall.json.context, /— TEAM/);
    assert.match(recall.json.context, /— MINE/);
    await call("sam", "/v1/remember", { title: `Solo staging ${MARK}`, summary });
    for (let i = 0; i < 50 && (await store.runJob({})); i++);
    const solo = await call("sam", "/v1/recall", { query: `staging resets sunday ${MARK}`, tokenBudget: 4000 });
    assert.ok(solo.json.atoms.length > 0);
    assert.ok(solo.json.atoms.every((atom: { space?: string }) => atom.space === undefined), "a solo user got space labels");
  });

  it("the dashboard reads mine, the team's or both, and only a member's own team", async () => {
    const get = async (persona: string, path: string) => {
      const response = await fetch(`${baseUrl}${path}`, { headers: { authorization: `Bearer ${keys[persona]}` } });
      return { status: response.status, json: (await response.json()) as any };
    };
    const team = await remember("alice", `Deploy freeze ${MARK}`, `No deploys on Fridays ${MARK}.`, "team");
    const mine = await remember("bob", `Bob scratch ${MARK}`, `Bob's own note ${MARK}.`, "mine");
    const ids = (snapshot: { nodes: Array<{ id: string }> }) => snapshot.nodes.map((node) => node.id);

    const bobMine = await get("bob", "/v1/graph");
    assert.ok(ids(bobMine.json).includes(mine.json.node.id));
    assert.ok(!ids(bobMine.json).includes(team.json.node.id), "mine scope showed a team note");

    const bobTeam = await get("bob", "/v1/graph?scope=team");
    assert.equal(bobTeam.status, 200);
    assert.ok(ids(bobTeam.json).includes(team.json.node.id));
    assert.ok(!ids(bobTeam.json).includes(mine.json.node.id), "team scope showed a private note");
    assert.ok(bobTeam.json.teamNodeIds.includes(team.json.node.id));

    const bobAll = await get("bob", "/v1/graph?scope=all");
    assert.ok(ids(bobAll.json).includes(team.json.node.id) && ids(bobAll.json).includes(mine.json.node.id));
    assert.ok(!bobAll.json.teamNodeIds.includes(mine.json.node.id), "a private note was marked team");

    const aliceAll = await get("alice", "/v1/graph?scope=all");
    assert.ok(!ids(aliceAll.json).includes(mine.json.node.id), "alice saw bob's private note");
    const carolTeam = await get("carol", "/v1/graph?scope=team");
    assert.ok(!ids(carolTeam.json).includes(team.json.node.id), "another team saw Acme's note");

    assert.equal((await get("bob", "/v1/stats?scope=team")).status, 200);
    assert.equal((await get("bob", "/v1/stats?scope=all")).json.error, "invalid_scope");
    assert.equal((await get("sam", "/v1/graph?scope=team")).json.error, "no_team");
    const bobMe = (await get("bob", "/v1/me")).json;
    assert.equal(bobMe.hasTeam, true);
    assert.equal(bobMe.teamOrgId, acme.clerkOrgId);
    const samMe = (await get("sam", "/v1/me")).json;
    assert.equal(samMe.hasTeam, false);
    assert.equal(samMe.teamOrgId, null);
  });
});
