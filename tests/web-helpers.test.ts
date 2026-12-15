import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defaultSignedOutView } from "../web/src/lib/signedOutView.js";
import { RetrievalTravel, easeTravel, flightDuration } from "../web/src/lib/graph3DTravel.js";
import { loadLayout, saveLayout } from "../web/src/lib/graphLayoutCache.js";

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
