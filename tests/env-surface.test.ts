import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";

/**
 * What is allowed to be an environment variable.
 *
 * The codebase read 44 of them and no deployment had ever set 30. An unset
 * variable is not configuration: it is a claim of configurability that nothing
 * honours, and it is paid for with a parse branch, a fallback, a test that
 * cannot assume the default, a line in this file's subject that drifts, and an
 * unanswerable "what is this set to in production?" — which can only be
 * checked by opening a deployment dashboard.
 *
 * So the rule, pinned here rather than in a style note nobody reads:
 *
 *  - `.env.example` documents DEPLOYMENT configuration and nothing else:
 *    secrets, endpoints, identity, topology, and the switches that decide which
 *    features are on.
 *  - Timeouts, intervals, retention windows, budgets and calibrated thresholds
 *    are named constants next to the code they govern. Changing one is then a
 *    reviewable diff sitting next to its rationale.
 *  - A few of those constants still read an override, because a test or the
 *    benchmark has to vary them. Those are TEST SEAMS. They are legitimate, and
 *    they must never be documented as if an operator should set them.
 */

const ROOT = new URL("../", import.meta.url);

/**
 * Overrides that exist for tests and the benchmark harness. Each one is read by
 * src/ and set by tests/ or bench/ — never by a deployment, and never listed in
 * .env.example.
 */
const TEST_SEAMS = new Set([
  "TROVE_ACTIVATION_FLUSH_MS",
  "TROVE_EMBEDDING_JOB_LIMIT",
  "TROVE_EVENT_PRUNE_MAX_ROWS",
  "TROVE_EVENT_RETENTION_DAYS",
  "TROVE_JOB_LEASE_SECONDS",
  "TROVE_LINT_MIN_INTERVAL_SECONDS",
  "TROVE_RECALL_RERANK_TIMEOUT_MS",
  "TROVE_RECONCILE_JUDGE_BUDGET",
  "TROVE_SEMANTIC_MAX_DISTANCE",
  // Per-process and per-request identity, not configuration at all.
  "TROVE_ACTOR_ID",
  "TROVE_REQUEST_ID",
  "TROVE_WORKER_ID",
  "TROVE_TEST_DB_PREFIX",
  // Behaviour that defaults ON; the off switch is documented in the code that
  // reads it, because reading this file should not suggest turning it off.
  "TROVE_TEMPORAL_SCOPE",
  "TROVE_SKILLS_DIR",
  // Opt-in file path override for GitOps/Docker workspace policy seeding (Layer 3).
  "TROVE_POLICY_FILE",
]);

/**
 * A ratchet, not a target. It exists so that adding a variable is a decision
 * somebody makes on purpose — with this line in the diff — rather than the path
 * of least resistance it was for the first forty-four.
 */
const MAX_DOCUMENTED = 48; // 29th BASETEN_API_KEY (a secret), 30th TROVE_LLM_PROVIDER (the provider switch).
// 46 -> 48 for PostHog browser analytics/logs/error tracking (web/src/lib/posthog.ts):
// VITE_POSTHOG_PROJECT_TOKEN (project token) and VITE_POSTHOG_HOST (ingestion endpoint),
// both inlined by Vite at web build time alongside VITE_CLERK_PUBLISHABLE_KEY.
// 43 -> 46 for Cloudflare R2 / S3 multimodal object storage (src/blobStore.ts):
// R2_ENDPOINT (endpoint), R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY (credentials).
// RAW_BLOB_BUCKET was already documented and is now consumed in src/blobStore.ts.
// 36 -> 41 for Loops communications (src/loops.ts): LOOPS_API_KEY (a secret) and
// four optional transactional template IDs (deployment identities; unset falls back
// to Loops events). Digest schedule and retry backoff are named constants in code.
// 30 -> 34 for paid plans: two payment-provider secrets, the provider's
// environment (an endpoint), and the product a deployment sells (an identity).
// 34 -> 36 for optional annual ($144/yr) and founding ($10/mo) Dodo product IDs
// (deployment identities). Plan limits and prices live in billing_plan (039_billing.sql), not env vars.
// 41 -> 43 for lifecycle pings (src/lifecycle.ts): TROVE_SLACK_WEBHOOK_URL (a
// secret for an external service) and TROVE_WAITLIST (a feature switch that keeps
// approval on with paid plans). Event thresholds are constants in src/lifecycle.ts.
// 24 -> 27 on 2026-09-05 for the three LANGFUSE_* credentials. Recorded rather
// than nudged: they are secrets for an external service, which is exactly what
// this file is for, and the raise is the decision the ratchet exists to force
// somebody to make in a diff.
// 27 -> 28 for TROVE_DREAM: a feature switch (src/dream.ts writes on its own,
// so it is opt-in until it has mileage). Its budget and interval are constants.

async function sourceFiles(dir: URL): Promise<URL[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: URL[] = [];
  for (const entry of entries) {
    const child = new URL(`${entry.name}${entry.isDirectory() ? "/" : ""}`, dir);
    if (entry.isDirectory()) files.push(...await sourceFiles(child));
    else if (entry.name.endsWith(".ts")) files.push(child);
  }
  return files;
}

async function envNamesReadBySource(): Promise<Set<string>> {
  const names = new Set<string>();
  for (const file of await sourceFiles(new URL("src/", ROOT))) {
    const text = await readFile(fileURLToPath(file), "utf8");
    for (const match of text.matchAll(/process\.env\.([A-Z_0-9]+)/g)) {
      names.add(match[1] as string);
    }
  }
  return names;
}

async function envNamesDocumented(): Promise<string[]> {
  const text = await readFile(fileURLToPath(new URL(".env.example", ROOT)), "utf8");
  const names: string[] = [];
  for (const line of text.split("\n")) {
    // Both live lines and the commented examples: a commented variable is still
    // this file telling an operator the variable is theirs to set.
    const match = /^#?\s*([A-Z][A-Z_0-9]*)=/.exec(line.trim());
    if (match) names.push(match[1] as string);
  }
  return [...new Set(names)];
}

describe("environment surface", () => {
  it("documents no variable the code does not read", async () => {
    const documented = await envNamesDocumented();
    const read = await envNamesReadBySource();
    // Consumed outside src/: by the web build, by the platform, or — for
    // LANGFUSE_BASE_URL — by the vendor SDK itself, which reads its own
    // endpoint. Documenting a variable somebody must set is right even when the
    // code that reads it is not ours.
    const outsideSrc = new Set([
      "VITE_CLERK_PUBLISHABLE_KEY",
      "VITE_POSTHOG_PROJECT_TOKEN",
      "VITE_POSTHOG_HOST",
      "LANGFUSE_BASE_URL",
    ]);
    const stale = documented.filter((name) => !read.has(name) && !outsideSrc.has(name));
    assert.deepEqual(stale, [], "these are documented but nothing reads them");
  });

  it("does not present a test seam as deployment configuration", async () => {
    const documented = await envNamesDocumented();
    const leaked = documented.filter((name) => TEST_SEAMS.has(name));
    assert.deepEqual(leaked, [], "a test seam is not something an operator should set");
  });

  it("keeps the documented surface small enough to hold in your head", async () => {
    const documented = await envNamesDocumented();
    assert.ok(
      documented.length <= MAX_DOCUMENTED,
      `.env.example documents ${documented.length} variables (cap ${MAX_DOCUMENTED}). `
      + "Adding one should be a decision, not a reflex: is this a secret, an "
      + "endpoint, an identity, or a feature switch? If it is a timeout, an "
      + "interval or a threshold, make it a constant instead.",
    );
  });

  it("has no variable that is neither documented nor a declared seam", async () => {
    const documented = new Set(await envNamesDocumented());
    const read = await envNamesReadBySource();
    // Node's own, and the platform's.
    const ambient = new Set(["NODE_ENV", "PORT"]);
    const undeclared = [...read]
      .filter((name) => !documented.has(name) && !TEST_SEAMS.has(name) && !ambient.has(name))
      .sort();
    assert.deepEqual(
      undeclared,
      [],
      "every variable is either deployment configuration (document it) or a test seam (list it)",
    );
  });
});

/**
 * The shape of a flag is a decision with a cost either way, so it is pinned
 * rather than left to whoever writes the next one.
 */
describe("feature flag defaults", () => {
  it("treats an unset default-on flag as on, and only an explicit no as off", async () => {
    const { featureEnabled } = await import("../src/flags.js");
    for (const value of [undefined, "", "1", "true", "yes", "on", "maybe"]) {
      assert.equal(featureEnabled(value), true, `${JSON.stringify(value)} should stay on`);
    }
    for (const value of ["0", "false", "no", "off", " OFF "]) {
      assert.equal(featureEnabled(value), false, `${JSON.stringify(value)} should turn it off`);
    }
  });

  it("keeps opt-in strict, so the expensive direction is never reached by accident", async () => {
    const { optedIn } = await import("../src/flags.js");
    for (const value of [undefined, "", "0", "false", "no", "off", "maybe"]) {
      assert.equal(optedIn(value), false, `${JSON.stringify(value)} must not opt in`);
    }
    for (const value of ["1", "true", "TRUE", "yes", "on", " true "]) {
      assert.equal(optedIn(value), true, `${JSON.stringify(value)} should opt in`);
    }
  });
});
