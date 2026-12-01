import assert from "node:assert/strict";
import test from "node:test";
import { loadLayout, saveLayout } from "../web/src/lib/graphLayoutCache.js";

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

test("a layout saved under the old forces is not restored, and is cleared on the next save", () => {
  const old = JSON.stringify({ owner: "u1", savedAt: Date.now(), nodes: [["a", 1, 2]] });
  const store = stubStorage({ "trove:graph-layout:v1": old, "trove:graph-layout:v2": old });
  assert.equal(loadLayout("u1"), null);
  saveLayout("u1", [{ id: "a", x: 10.4, y: -3.6 }]);
  assert.equal(store.has("trove:graph-layout:v1"), false);
  assert.equal(store.has("trove:graph-layout:v2"), false);
  assert.deepEqual([...(loadLayout("u1") ?? [])], [["a", { x: 10, y: -4 }]]);
});

test("blocked storage neither throws nor restores a layout", () => {
  stubStorage({}, true);
  assert.doesNotThrow(() => saveLayout("u1", [{ id: "a", x: 1, y: 1 }]));
  assert.equal(loadLayout("u1"), null);
});
