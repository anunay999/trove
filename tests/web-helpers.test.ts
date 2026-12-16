import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defaultSignedOutView } from "../web/src/lib/signedOutView.js";
import { RetrievalTravel, easeTravel, flightDuration } from "../web/src/lib/graph3DTravel.js";
import { loadLayout, saveLayout } from "../web/src/lib/graphLayoutCache.js";
import {
  ACTIVE_SPACE_EVENT,
  ACTIVE_SPACE_STORAGE_KEY,
  RESERVED_SLUGS,
  formatSpaceDisplay,
  formatSpaceRef,
  getActiveSpace,
  isValidSlug,
  parseSpaceRef,
  readSpaceFromSearch,
  setActiveSpace,
  slugifyInput,
  subscribeActiveSpace,
  syncActiveSpaceFromUrl,
  writeSpaceToSearch,
} from "../web/src/lib/spaceState.js";

describe("signed-out view helper", () => {
  const app = readFileSync(fileURLToPath(new URL("../web/src/App.tsx", import.meta.url)), "utf8");

  // Without Clerk an API key is the only credential, so the key form must be the
  // default wherever the dashboard is served. It used to be the default only on
  // app.* hosts, which left a self-hosted dashboard on localhost:8787 showing
  // "/v1/stats failed: 401" and nothing to type a key into.
  it("without Clerk the key form is the default view", () => {
    assert.equal(defaultSignedOutView(false), "connect");
  });

  it("with Clerk the landing stays the default view", () => {
    assert.equal(defaultSignedOutView(true), "landing");
  });

  // The helper only helps if App uses it everywhere it picks a signed-out view:
  // the initial state, disconnecting a key, and submitting one (a refused key
  // must land back on the form, not on a bare 401).
  it("App picks every signed-out view through the helper, never by hostname", () => {
    assert.doesNotMatch(app, /isAppHost && !clerkEnabled \? "connect"/);
    assert.doesNotMatch(app, /setSignedOutView\("landing"\)/);
    assert.match(app, /defaultSignedOutView\(clerkEnabled\)/);
  });
});

describe("3D graph retrieval travel", () => {
  const known = new Set(["seed", "neighbor", "answer"]);
  const lit = (entries: Array<[string, number]>) =>
    new Map(entries.map(([id, at]) => [id, { state: "seed" as const, hops: 0, at }]));

  it("camera visits only known retrieved nodes, in event order, without duplicate stops", () => {
    const travel = new RetrievalTravel();
    travel.ingest(new Map(), known);
    const events = lit([["neighbor", 2], ["unknown", 0], ["seed", 1]]);
    travel.ingest(events, known);
    travel.ingest(events, known);
    assert.equal(travel.next(), "seed");
    assert.equal(travel.next(), "neighbor");
    assert.equal(travel.next(), undefined);
  });

  it("orbit interruption persists through later events until a new question begins", () => {
    const travel = new RetrievalTravel();
    travel.ingest(lit([["seed", 1]]), known);
    travel.interrupt();
    travel.ingest(lit([["seed", 1], ["neighbor", 2]]), known);
    assert.equal(travel.next(), undefined);
    travel.ingest(new Map(), known);
    travel.ingest(lit([["answer", 3]]), known);
    assert.equal(travel.next(), "answer");
  });

  it("closing chat clears all pending movement", () => {
    const travel = new RetrievalTravel();
    travel.ingest(lit([["seed", 1]]), known);
    travel.ingest(null, known);
    assert.equal(travel.active, false);
    assert.equal(travel.pending, false);
  });

  it("large recalls have bounded camera stops and easing never overshoots", () => {
    const travel = new RetrievalTravel();
    const ids = Array.from({ length: 50 }, (_, i) => String(i));
    travel.ingest(lit(ids.map((id, i) => [id, i])), new Set(ids));
    const visits: string[] = [];
    while (travel.pending) visits.push(travel.next()!);
    assert.deepEqual(visits, ids.slice(-5));
    assert.equal(easeTravel(-1), 0);
    assert.equal(easeTravel(1.2), 1);
    assert.equal(easeTravel(0.5), 0.5);
    assert.equal(flightDuration(0), 1000);
    assert.equal(flightDuration(10000), 1800);
  });
});

describe("graph layout cache", () => {
  function stubStorage(initial: Record<string, string> = {}, blocked = false) {
    const store = new Map(Object.entries(initial));
    const guard = () => {
      if (blocked) throw new Error("SecurityError");
    };
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (key: string) => (guard(), store.get(key) ?? null),
        setItem: (key: string, value: string) => (guard(), void store.set(key, value)),
        removeItem: (key: string) => (guard(), void store.delete(key)),
      },
    });
    return store;
  }

  it("a layout saved under the old forces is not restored, and is cleared on the next save", () => {
    const old = JSON.stringify({ owner: "u1", savedAt: Date.now(), nodes: [["a", 1, 2]] });
    const store = stubStorage({ "trove:graph-layout:v1": old, "trove:graph-layout:v2": old });
    assert.equal(loadLayout("u1"), null);
    saveLayout("u1", [{ id: "a", x: 10.4, y: -3.6 }]);
    assert.equal(store.has("trove:graph-layout:v1"), false);
    assert.equal(store.has("trove:graph-layout:v2"), false);
    assert.deepEqual([...(loadLayout("u1") ?? [])], [["a", { x: 10, y: -4 }]]);
  });

  it("blocked storage neither throws nor restores a layout", () => {
    stubStorage({}, true);
    assert.doesNotThrow(() => saveLayout("u1", [{ id: "a", x: 1, y: 1 }]));
    assert.equal(loadLayout("u1"), null);
  });
});

describe("spaceState pure helpers", () => {
  it("isValidSlug enforces pattern, length bounds, and reserved slugs", () => {
    for (const valid of ["a", "0", "acme", "eng-1", "team_2.0", "a".repeat(64)]) {
      assert.equal(isValidSlug(valid), true, `expected ${valid} to be valid`);
    }
    for (const invalid of [
      "",
      "Acme",
      "acme corp",
      "-acme",
      "acme-",
      ".acme",
      "acme_",
      "acme/eng",
      "a".repeat(65),
    ]) {
      assert.equal(isValidSlug(invalid), false, `expected ${invalid} to be invalid`);
    }
    assert.equal(isValidSlug(123 as unknown as string), false);
    for (const reserved of RESERVED_SLUGS) {
      assert.equal(isValidSlug(reserved), false, `expected reserved slug ${reserved} to be rejected`);
    }
  });

  it("slugifyInput normalizes display names into valid slug suggestions", () => {
    assert.equal(slugifyInput("  Acme Corp  "), "acme-corp");
    assert.equal(slugifyInput("R&D / Core v2.0!"), "r-d-core-v2.0");
    assert.equal(slugifyInput("---hello_world---"), "hello_world");
    assert.equal(slugifyInput("!!!"), "");
    assert.equal(slugifyInput("a".repeat(80)).length, 64);
  });

  it("parseSpaceRef, formatSpaceRef, and formatSpaceDisplay handle valid and invalid refs", () => {
    assert.deepEqual(parseSpaceRef("acme/eng"), { org: "acme", graph: "eng" });
    assert.deepEqual(parseSpaceRef("  acme-1/core_v2.0  "), { org: "acme-1", graph: "core_v2.0" });
    for (const bad of [null, undefined, "", "   ", "acme", "acme/eng/extra", "Acme/eng", "admin/eng", "acme/default"]) {
      assert.equal(parseSpaceRef(bad), null, `expected ${String(bad)} to parse as null`);
    }

    assert.equal(formatSpaceRef(" Acme ", " ENG "), "acme/eng");
    assert.equal(formatSpaceDisplay("acme/eng"), "acme / eng");
    assert.equal(formatSpaceDisplay("not-a-space"), "not-a-space");
  });

  it("readSpaceFromSearch and writeSpaceToSearch round-trip and preserve sibling params", () => {
    assert.equal(readSpaceFromSearch("?space=acme/eng"), "acme/eng");
    assert.equal(readSpaceFromSearch("?tab=graph&space=acme%2Feng"), "acme/eng");
    assert.equal(readSpaceFromSearch("space=acme/eng"), "acme/eng");
    assert.equal(readSpaceFromSearch(""), null);
    assert.equal(readSpaceFromSearch("?tab=graph"), null);
    assert.equal(readSpaceFromSearch("?space=admin/eng"), null);
    assert.equal(readSpaceFromSearch("?space=acme"), null);

    const written = writeSpaceToSearch("?tab=graph&q=refund", "acme/eng");
    assert.equal(readSpaceFromSearch(written), "acme/eng");
    const writtenParams = new URLSearchParams(written);
    assert.equal(writtenParams.get("tab"), "graph");
    assert.equal(writtenParams.get("q"), "refund");

    assert.equal(writeSpaceToSearch(written, null), "?tab=graph&q=refund");
    assert.equal(writeSpaceToSearch("?space=acme/eng", null), "");
    assert.equal(writeSpaceToSearch("?space=acme/eng", "invalid"), "");
    assert.equal(writeSpaceToSearch("", "acme/ops"), "?space=acme%2Fops");
  });
});

describe("spaceState storage, URL, and listener sync", () => {
  const hadWindow = "window" in globalThis;
  const originalWindow = (globalThis as Record<string, unknown>).window;

  const storageMap = new Map<string, string>();
  const storageListeners: Array<(event: { key: string | null; newValue: string | null }) => void> = [];
  const dispatchedEvents: Array<{ type: string; detail: unknown }> = [];
  const replacedUrls: string[] = [];

  const mockLocation = {
    pathname: "/graph",
    search: "?tab=graph&space=acme/eng",
    hash: "#focus",
  };

  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      location: mockLocation,
      localStorage: {
        getItem: (key: string) => storageMap.get(key) ?? null,
        setItem: (key: string, value: string) => void storageMap.set(key, value),
        removeItem: (key: string) => void storageMap.delete(key),
      },
      history: {
        state: { idx: 0 },
        replaceState: (_state: unknown, _unused: string, url: string) => {
          replacedUrls.push(url);
          const parsed = new URL(url, "https://trove.test");
          mockLocation.pathname = parsed.pathname;
          mockLocation.search = parsed.search;
          mockLocation.hash = parsed.hash;
        },
      },
      addEventListener: (
        type: string,
        listener: (event: { key: string | null; newValue: string | null }) => void,
      ) => {
        if (type === "storage") storageListeners.push(listener);
      },
      dispatchEvent: (event: { type: string; detail?: unknown }) => {
        dispatchedEvents.push({ type: event.type, detail: event.detail });
        return true;
      },
    },
  });

  after(() => {
    if (hadWindow) {
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        value: originalWindow,
      });
    } else {
      delete (globalThis as Record<string, unknown>).window;
    }
  });

  it("initializes from URL ?space= and persists to localStorage", () => {
    assert.equal(getActiveSpace(), "acme/eng");
    assert.equal(storageMap.get(ACTIVE_SPACE_STORAGE_KEY), "acme/eng");
  });

  it("setActiveSpace updates storage, URL, subscribers, and CustomEvent without duplicate notifications", () => {
    const seen: Array<string | null> = [];
    const unsubscribe = subscribeActiveSpace((space) => seen.push(space));

    assert.equal(setActiveSpace("beta/ops"), "beta/ops");
    assert.equal(getActiveSpace(), "beta/ops");
    assert.equal(storageMap.get(ACTIVE_SPACE_STORAGE_KEY), "beta/ops");
    assert.equal(replacedUrls.at(-1), "/graph?tab=graph&space=beta%2Fops#focus");
    assert.deepEqual(seen, ["beta/ops"]);
    assert.deepEqual(dispatchedEvents.at(-1), { type: ACTIVE_SPACE_EVENT, detail: "beta/ops" });

    // Re-setting the same value is a no-op for notifications.
    assert.equal(setActiveSpace("beta/ops"), "beta/ops");
    assert.deepEqual(seen, ["beta/ops"]);

    // syncUrl: false skips history.replaceState while still updating storage & listeners.
    const urlCountBefore = replacedUrls.length;
    assert.equal(setActiveSpace("beta/core", { syncUrl: false }), "beta/core");
    assert.equal(replacedUrls.length, urlCountBefore);
    assert.equal(storageMap.get(ACTIVE_SPACE_STORAGE_KEY), "beta/core");
    assert.deepEqual(seen, ["beta/ops", "beta/core"]);

    // Invalid or null clears active space, storage, and URL param while preserving sibling params + hash.
    assert.equal(setActiveSpace(null), null);
    assert.equal(getActiveSpace(), null);
    assert.equal(storageMap.has(ACTIVE_SPACE_STORAGE_KEY), false);
    assert.equal(replacedUrls.at(-1), "/graph?tab=graph#focus");
    assert.deepEqual(seen, ["beta/ops", "beta/core", null]);

    unsubscribe();
    setActiveSpace("beta/after-unsub");
    assert.deepEqual(seen, ["beta/ops", "beta/core", null]);
  });

  it("syncActiveSpaceFromUrl updates state and storage without calling history.replaceState", () => {
    const seen: Array<string | null> = [];
    const unsubscribe = subscribeActiveSpace((space) => seen.push(space));
    const urlCountBefore = replacedUrls.length;

    assert.equal(syncActiveSpaceFromUrl("?space=gamma/sales"), "gamma/sales");
    assert.equal(getActiveSpace(), "gamma/sales");
    assert.equal(storageMap.get(ACTIVE_SPACE_STORAGE_KEY), "gamma/sales");
    assert.equal(replacedUrls.length, urlCountBefore);
    assert.deepEqual(seen, ["gamma/sales"]);

    assert.equal(syncActiveSpaceFromUrl("?tab=overview"), null);
    assert.equal(storageMap.has(ACTIVE_SPACE_STORAGE_KEY), false);
    assert.deepEqual(seen, ["gamma/sales", null]);
    unsubscribe();
  });

  it("reacts to cross-tab storage events only for ACTIVE_SPACE_STORAGE_KEY", () => {
    const seen: Array<string | null> = [];
    const unsubscribe = subscribeActiveSpace((space) => seen.push(space));
    assert.equal(storageListeners.length, 1);
    const fireStorage = storageListeners[0]!;

    fireStorage({ key: "unrelated_key", newValue: "delta/ignored" });
    assert.equal(getActiveSpace(), null);
    assert.deepEqual(seen, []);

    fireStorage({ key: ACTIVE_SPACE_STORAGE_KEY, newValue: "delta/data" });
    assert.equal(getActiveSpace(), "delta/data");
    assert.deepEqual(seen, ["delta/data"]);

    fireStorage({ key: ACTIVE_SPACE_STORAGE_KEY, newValue: "invalid/slug/extra" });
    assert.equal(getActiveSpace(), null);
    assert.deepEqual(seen, ["delta/data", null]);

    unsubscribe();
  });
});

