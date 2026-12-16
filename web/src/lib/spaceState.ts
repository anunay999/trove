/**
 * Active isolated graph space state (`<org>/<graph>` or `null` for default/all).
 *
 * Pure helpers (`isValidSlug`, `parseSpaceRef`, `formatSpaceRef`,
 * `readSpaceFromSearch`, `writeSpaceToSearch`) run without a DOM so they can be
 * unit-tested directly under Node. Stateful helpers sync between the URL
 * `?space=` parameter, `localStorage` (`trove_active_space`), and lightweight
 * subscribers so React components stay in lockstep.
 */

export const ACTIVE_SPACE_STORAGE_KEY = "trove_active_space";
export const ACTIVE_SPACE_EVENT = "trove:active-space-changed";

/** Matches backend `SLUG_PATTERN` in `src/orgStore.ts`. */
export const SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/;

/** Matches backend `RESERVED_SLUGS` in `src/orgStore.ts`. */
export const RESERVED_SLUGS: ReadonlySet<string> = new Set([
  "all",
  "mine",
  "team",
  "personal",
  "shared",
  "default",
  "admin",
]);

/** Returns true when `slug` is a valid non-reserved org or graph slug. */
export function isValidSlug(slug: string): boolean {
  if (typeof slug !== "string") return false;
  return SLUG_PATTERN.test(slug) && !RESERVED_SLUGS.has(slug);
}

/** Convert a display name like "Acme Corp" into a slug suggestion like "acme-corp". */
export function slugifyInput(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "")
    .slice(0, 64);
}

/** Parse `<org>/<graph>` into validated slugs, or return `null` when invalid. */
export function parseSpaceRef(
  raw: string | null | undefined,
): { org: string; graph: string } | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parts = trimmed.split("/");
  if (parts.length !== 2) return null;
  const [org, graph] = parts;
  if (!org || !graph || !isValidSlug(org) || !isValidSlug(graph)) return null;
  return { org, graph };
}

/** Format an org and graph slug into the canonical `<org>/<graph>` reference. */
export function formatSpaceRef(org: string, graph: string): string {
  return `${org.trim().toLowerCase()}/${graph.trim().toLowerCase()}`;
}

/** Human-friendly display format (`acme / engineering`) for headers and pills. */
export function formatSpaceDisplay(space: string): string {
  const parsed = parseSpaceRef(space);
  if (!parsed) return space;
  return `${parsed.org} / ${parsed.graph}`;
}

/** Read and validate `?space=<org>/<graph>` from a URL search string. */
export function readSpaceFromSearch(search: string): string | null {
  const raw = new URLSearchParams(search).get("space");
  const parsed = parseSpaceRef(raw);
  return parsed ? formatSpaceRef(parsed.org, parsed.graph) : null;
}

/** Return a new search string (`?a=1&space=org/graph` or `""`) with `space` updated. */
export function writeSpaceToSearch(search: string, space: string | null): string {
  const params = new URLSearchParams(search);
  const parsed = parseSpaceRef(space);
  if (parsed) {
    params.set("space", formatSpaceRef(parsed.org, parsed.graph));
  } else {
    params.delete("space");
  }
  const qs = params.toString();
  return qs ? `?${qs}` : "";
}

type StorageEventLike = {
  key: string | null;
  newValue: string | null;
};

type CustomEventCtor = new (type: string, init?: { detail?: unknown }) => unknown;

type BrowserWindowLike = {
  localStorage: {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
    removeItem(key: string): void;
  };
  location: {
    pathname: string;
    search: string;
    hash: string;
  };
  history: {
    state: unknown;
    replaceState(data: unknown, unused: string, url?: string | URL | null): void;
  };
  addEventListener(type: "storage", listener: (event: StorageEventLike) => void): void;
  dispatchEvent(event: unknown): boolean;
  CustomEvent?: CustomEventCtor;
};

function getBrowserWindow(): BrowserWindowLike | null {
  const candidate = (globalThis as { window?: BrowserWindowLike }).window;
  return candidate ?? null;
}

type SpaceListener = (space: string | null) => void;

const listeners = new Set<SpaceListener>();
let initialized = false;
let currentSpace: string | null = null;
let storageListenerAttached = false;

function readStorageSpace(): string | null {
  const win = getBrowserWindow();
  if (!win) return null;
  try {
    const raw = win.localStorage.getItem(ACTIVE_SPACE_STORAGE_KEY);
    const parsed = parseSpaceRef(raw);
    return parsed ? formatSpaceRef(parsed.org, parsed.graph) : null;
  } catch {
    return null;
  }
}

function writeStorageSpace(space: string | null): void {
  const win = getBrowserWindow();
  if (!win) return;
  try {
    if (space) win.localStorage.setItem(ACTIVE_SPACE_STORAGE_KEY, space);
    else win.localStorage.removeItem(ACTIVE_SPACE_STORAGE_KEY);
  } catch {
    // Ignore storage quota or private-mode failures.
  }
}

function syncWindowUrl(space: string | null): void {
  const win = getBrowserWindow();
  if (!win) return;
  const nextSearch = writeSpaceToSearch(win.location.search, space);
  const nextUrl = `${win.location.pathname}${nextSearch}${win.location.hash}`;
  const currentUrl = `${win.location.pathname}${win.location.search}${win.location.hash}`;
  if (nextUrl !== currentUrl) {
    win.history.replaceState(win.history.state, "", nextUrl);
  }
}

function notify(space: string | null): void {
  for (const listener of listeners) {
    listener(space);
  }
  const win = getBrowserWindow();
  const CustomEventRef =
    win?.CustomEvent ?? (globalThis as { CustomEvent?: CustomEventCtor }).CustomEvent;
  if (win && typeof CustomEventRef === "function") {
    win.dispatchEvent(new CustomEventRef(ACTIVE_SPACE_EVENT, { detail: space }));
  }
}

function ensureInitialized(): void {
  if (initialized) return;
  initialized = true;
  const win = getBrowserWindow();
  if (!win) {
    currentSpace = null;
    return;
  }
  const fromUrl = readSpaceFromSearch(win.location.search);
  if (fromUrl) {
    currentSpace = fromUrl;
    writeStorageSpace(fromUrl);
  } else {
    currentSpace = readStorageSpace();
  }
  if (!storageListenerAttached) {
    storageListenerAttached = true;
    win.addEventListener("storage", (event) => {
      if (event.key !== ACTIVE_SPACE_STORAGE_KEY) return;
      const parsed = parseSpaceRef(event.newValue);
      const next = parsed ? formatSpaceRef(parsed.org, parsed.graph) : null;
      if (next !== currentSpace) {
        currentSpace = next;
        notify(next);
      }
    });
  }
}

/** Return the currently selected isolated graph (`<org>/<graph>`) or `null` for default/all. */
export function getActiveSpace(): string | null {
  ensureInitialized();
  return currentSpace;
}

/** Update the active space, persist to localStorage, optionally sync `?space=`, and notify listeners. */
export function setActiveSpace(
  next: string | null,
  options: { syncUrl?: boolean } = {},
): string | null {
  ensureInitialized();
  const parsed = parseSpaceRef(next);
  const normalized = parsed ? formatSpaceRef(parsed.org, parsed.graph) : null;
  const changed = normalized !== currentSpace;
  currentSpace = normalized;
  writeStorageSpace(normalized);
  if (options.syncUrl !== false) {
    syncWindowUrl(normalized);
  }
  if (changed) {
    notify(normalized);
  }
  return normalized;
}

/** Re-read `?space=` from a URL (e.g. on browser `popstate`) without pushing history. */
export function syncActiveSpaceFromUrl(search?: string): string | null {
  ensureInitialized();
  const win = getBrowserWindow();
  const rawSearch = search ?? (win ? win.location.search : "");
  const next = readSpaceFromSearch(rawSearch);
  const changed = next !== currentSpace;
  currentSpace = next;
  writeStorageSpace(next);
  if (changed) {
    notify(next);
  }
  return next;
}

/** Subscribe to active space changes. Returns an unsubscribe function. */
export function subscribeActiveSpace(listener: SpaceListener): () => void {
  ensureInitialized();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
