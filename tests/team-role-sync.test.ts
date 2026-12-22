import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { createSign, generateKeyPairSync } from "node:crypto";
import type { UserStore } from "../src/users.js";
import { isolateDatabase } from "./helpers.js";

/** Clerk owns team roles. A promotion or demotion there has to reach the stored role that team-admin checks read. */
await isolateDatabase("team_role_sync");
const databaseUrl = process.env.DATABASE_URL;

describe("a role change in Clerk reaches Trove", { skip: databaseUrl ? false : "requires a Postgres DATABASE_URL" }, () => {
  const stamp = Date.now();
  const org = { clerkOrgId: `org_roles_${stamp}`, name: "roles" };
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const realFetch = globalThis.fetch;
  const realSecret = process.env.CLERK_SECRET_KEY;
  let clerkRole: string | null | "unreachable" = "org:member";
  let clerkAuth: typeof import("../src/clerkAuth.js");
  let users: UserStore;

  before(async () => {
    process.env.CLERK_SECRET_KEY = "sk_test_role_sync";
    // The Clerk SDK keeps the fetch it finds at import time, so stub it first.
    globalThis.fetch = async (input) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes("/jwks")) {
        return Response.json({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "role-sync", use: "sig", alg: "RS256" }] });
      }
      if (clerkRole === "unreachable") throw new Error("Clerk is down");
      const data = clerkRole ? [{ id: "mem_1", role: clerkRole, organization: { id: org.clerkOrgId, name: org.name } }] : [];
      return Response.json({ data, total_count: data.length });
    };
    clerkAuth = await import("../src/clerkAuth.js");
    const { UserStore: UserStoreCtor } = await import("../src/users.js");
    users = new UserStoreCtor({ connectionString: databaseUrl! });
  });

  after(async () => {
    globalThis.fetch = realFetch;
    if (realSecret === undefined) delete process.env.CLERK_SECRET_KEY;
    else process.env.CLERK_SECRET_KEY = realSecret;
    await users?.close();
  });

  async function member(name: string, role: "admin" | "member") {
    const user = await users.ensureUser({ clerkUserId: `user_${name}_${stamp}` });
    await users.setUserStatus(user.clerkUserId, "active", user.id);
    await users.joinOrg(user.id, { ...org, role });
    return { userId: user.id, clerkUserId: user.clerkUserId };
  }
  /** A fresh resolver has an empty cache, as after the cache expires. */
  const agentRole = async (user: { userId: string; clerkUserId: string }) => (await clerkAuth.createSpacesResolver(users)(user)).teamRole;

  it("for API keys and OAuth: demoted, promoted, removed, and unchanged while Clerk is down", async () => {
    const user = await member("agent", "admin");
    clerkRole = "org:member";
    assert.equal(await agentRole(user), "member", "a demoted admin kept the admin role");
    assert.equal((await users.spacesFor(user.userId)).teamRole, "member", "the demotion was not stored");
    clerkRole = "org:admin";
    assert.equal(await agentRole(user), "admin");
    clerkRole = "unreachable";
    assert.equal(await agentRole(user), "admin");
    clerkRole = null;
    assert.equal(await agentRole(user), null);
    assert.equal((await users.spacesFor(user.userId)).clerkOrgId, null);
  });

  it("for a dashboard session in the team it already had active", async () => {
    const user = await member("session", "admin");
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const now = Math.floor(Date.now() / 1000);
    const unsigned = `${encode({ alg: "RS256", typ: "JWT", kid: "role-sync" })}.${encode({
      sub: user.clerkUserId, iss: "https://clerk.test", iat: now, nbf: now - 5, exp: now + 60, v: 2, o: { id: org.clerkOrgId, slg: "roles", rol: "member" },
    })}`;
    const token = `${unsigned}.${createSign("RSA-SHA256").update(unsigned).sign(privateKey, "base64url")}`;
    const resolved = await clerkAuth.createClerkResolver(users)!(token);
    assert.equal(resolved?.spaces?.clerkOrgId, org.clerkOrgId);
    assert.equal(resolved?.spaces?.teamRole, "member", "a demoted admin kept the admin role");
  });
});
