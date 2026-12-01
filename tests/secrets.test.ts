import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { suiteStore, closeStore } from "./helpers.js";
import { ingest, remember } from "../src/agentOps.js";
import { findSecrets, TeamSpaceError } from "../src/spaces.js";
import type { RememberInput } from "../src/contracts.js";

// Every value here is fake.
const SHAPES: Array<[label: string, text: string, value: string]> = [
  ["connection string with a password", "use postgresql://svc.reader:Zx81QWERtyuiop12AsdfGhjk@db.example.com:6432/app", "Zx81QWERtyuiop12AsdfGhjk"],
  ["bearer token", "curl -H 'Authorization: Bearer abcDEF0123456789ghiJKL0123456789'", "Bearer abcDEF0123456789ghiJKL0123456789"],
  ["private key", "-----BEGIN RSA PRIVATE KEY-----", "-----BEGIN RSA PRIVATE KEY-----"],
  ["Stripe secret key", "STRIPE=sk_test_abcdefghijklmnop1234", "sk_test_abcdefghijklmnop1234"],
  ["AWS access key", "key id ASIAABCDEFGHIJKLMNOP here", "ASIAABCDEFGHIJKLMNOP"],
  ["JSON web token", "token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijk", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijk"],
];

describe("secret detection", () => {
  for (const [label, text, value] of SHAPES) {
    it(`locates a ${label} without quoting it`, () => {
      const found = findSecrets(text);
      assert.equal(found.length, 1, JSON.stringify(found));
      assert.equal(found[0]!.label, label);
      assert.equal(text.slice(found[0]!.start, found[0]!.end), value, "the span covers exactly the secret");
    });
  }

  it("leaves placeholders, local defaults and prose alone", () => {
    for (const text of [
      "Authorization: Bearer <your trove_ key>",
      "postgres://trove:trove@localhost:5433/trove",
      "the bearer token budget is 8000 tokens",
      "Rotate the API key monthly.",
    ]) assert.deepEqual(findSecrets(text), [], text);
  });
});

describe("remember and ingest refuse secrets", () => {
  const { store, context, stamp } = suiteStore("secrets");
  after(async () => {
    await closeStore(store);
  });

  it("refuses the write, names the kind, never echoes the value, and stores nothing", async () => {
    const value = "Zx81QWERtyuiop12AsdfGhjk";
    const title = `Prod replica access ${stamp}`;
    const summary = `Read with postgresql://ro.user:${value}@db.example.com:6432/app`;
    const refused = (error: unknown): boolean => {
      assert.ok(error instanceof TeamSpaceError, String(error));
      assert.equal(error.code, "secret_in_write");
      assert.match(error.message, /connection string with a password/);
      assert.ok(!error.message.includes(value), "the refusal must not repeat the secret");
      return true;
    };
    await assert.rejects(remember(store, { title, summary } as RememberInput, context), refused);
    await assert.rejects(ingest(store, { kind: "paste", title, contentText: summary, metadata: {} }, context), refused);
    const hits = await store.grep({ pattern: value, scope: "all", limit: 5, caseSensitive: false }, context);
    assert.equal(hits.matches.length, 0, "nothing from the refused writes was stored");
  });

  it("still saves the same note once the secret is removed", async () => {
    const saved = await remember(store, {
      title: `Prod replica access ${stamp} clean`,
      summary: "Read with the replica service entry in ~/.pg_service.conf; the password lives in ~/.pgpass.",
    } as RememberInput, context);
    assert.ok(saved.node.id);
  });
});
