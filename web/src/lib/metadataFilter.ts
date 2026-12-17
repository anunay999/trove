const FORBIDDEN_METADATA_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const INTERNAL_METADATA_KEYS = new Set([
  "keptPrivateAt",
  "sharedFrom",
  "sharedAt",
  "mediaExtraction",
  "documentExtraction",
  "episodeOf",
  "episodeOrdinal",
  "kind",
  "filename",
]);

const FINITE_NUMBER_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const MAX_DISPLAY_VALUE_LEN = 64;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function truncateDisplay(value: string, maxLen = MAX_DISPLAY_VALUE_LEN): string {
  if (value.length <= maxLen) return value;
  return `${value.slice(0, maxLen - 1)}…`;
}

function unquoteString(raw: string): { ok: true; value: string } | { ok: false; error: string } {
  const quote = raw[0];
  if (quote !== "\"" && quote !== "'") {
    return { ok: false, error: "Expected quoted string." };
  }
  if (raw.length < 2 || raw[raw.length - 1] !== quote) {
    return { ok: false, error: "Unterminated quoted string in metadata filter." };
  }

  if (quote === "\"") {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed === "string") return { ok: true, value: parsed };
    } catch {
      return { ok: false, error: `Invalid quoted string ${raw}.` };
    }
  }

  // Single-quoted string: walk escapes cleanly to ensure closing quote is unescaped.
  let out = "";
  let i = 1;
  while (i < raw.length - 1) {
    const ch = raw[i];
    if (ch === undefined) break;
    if (ch === "\\") {
      const next = raw[i + 1];
      if (next === undefined || i + 1 >= raw.length - 1) {
        return { ok: false, error: "Unterminated escape sequence in metadata filter." };
      }
      if (next === "n") out += "\n";
      else if (next === "t") out += "\t";
      else if (next === "r") out += "\r";
      else out += next;
      i += 2;
      continue;
    }
    if (ch === quote) {
      return { ok: false, error: `Unexpected quote inside ${raw}.` };
    }
    out += ch;
    i += 1;
  }
  return { ok: true, value: out };
}

function parseFilterValue(
  raw: string,
): { ok: true; value: unknown } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: "Missing metadata value." };
  }

  const first = trimmed[0];
  if (first === "\"" || first === "'") {
    return unquoteString(trimmed);
  }
  if (trimmed === "true") return { ok: true, value: true };
  if (trimmed === "false") return { ok: true, value: false };
  if (trimmed === "null") return { ok: true, value: null };
  if (first === "[" || first === "{") {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return { ok: true, value: parsed };
    } catch {
      return { ok: false, error: `Invalid JSON value "${trimmed}".` };
    }
  }
  if (FINITE_NUMBER_RE.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isFinite(num)) return { ok: true, value: num };
  }
  return { ok: true, value: trimmed };
}

function splitTopLevelPairs(
  raw: string,
): { ok: true; segments: string[] } | { ok: false; error: string } {
  const segments: string[] = [];
  let start = 0;
  let inQuote: "\"" | "'" | null = null;
  let escapeNext = false;
  let braceDepth = 0;
  let bracketDepth = 0;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === undefined) break;

    if (inQuote !== null) {
      if (escapeNext) {
        escapeNext = false;
      } else if (ch === "\\") {
        escapeNext = true;
      } else if (ch === inQuote) {
        inQuote = null;
      }
      continue;
    }

    if (ch === "\"" || ch === "'") {
      inQuote = ch;
    } else if (ch === "{") {
      braceDepth += 1;
    } else if (ch === "}") {
      braceDepth -= 1;
      if (braceDepth < 0) {
        return { ok: false, error: "Unexpected '}' in metadata filter." };
      }
    } else if (ch === "[") {
      bracketDepth += 1;
    } else if (ch === "]") {
      bracketDepth -= 1;
      if (bracketDepth < 0) {
        return { ok: false, error: "Unexpected ']' in metadata filter." };
      }
    } else if (ch === "," && braceDepth === 0 && bracketDepth === 0) {
      segments.push(raw.slice(start, i));
      start = i + 1;
    }
  }

  if (inQuote !== null) {
    return { ok: false, error: "Unterminated quoted string in metadata filter." };
  }
  if (braceDepth !== 0) {
    return { ok: false, error: "Unclosed '{' in metadata filter." };
  }
  if (bracketDepth !== 0) {
    return { ok: false, error: "Unclosed '[' in metadata filter." };
  }

  segments.push(raw.slice(start));
  return { ok: true, segments };
}

function findUnquotedEquals(segment: string): number {
  let inQuote: "\"" | "'" | null = null;
  let escapeNext = false;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (ch === undefined) break;
    if (inQuote !== null) {
      if (escapeNext) {
        escapeNext = false;
      } else if (ch === "\\") {
        escapeNext = true;
      } else if (ch === inQuote) {
        inQuote = null;
      }
      continue;
    }
    if (ch === "\"" || ch === "'") {
      inQuote = ch;
    } else if (ch === "=") {
      return i;
    }
  }
  return -1;
}

/**
 * Parse a user-entered metadata filter string supporting BOTH:
 * - Ergonomic `key=value, key2=value2` syntax (auto-coercing `true`/`false`/`null`,
 *   finite numbers, JSON arrays/objects, and respecting quoted strings), and
 * - Raw JSON object syntax (`{"project":"billing"}`).
 *
 * Returns `{ filter: null, error: null }` for blank input (or `{}`), and a
 * helpful inline error message when malformed.
 */
export function parseMetadataFilterInput(raw: string): {
  filter: Record<string, unknown> | null;
  error: string | null;
} {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { filter: null, error: null };
  }

  if (trimmed.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return {
        filter: null,
        error: "Invalid JSON object — use e.g. {\"project\":\"billing\"} or project=billing.",
      };
    }
    if (!isPlainObject(parsed)) {
      return {
        filter: null,
        error: "Metadata filter JSON must be a plain object (e.g. {\"project\":\"billing\"}).",
      };
    }
    const clean: Record<string, unknown> = {};
    let count = 0;
    for (const [key, value] of Object.entries(parsed)) {
      if (FORBIDDEN_METADATA_KEYS.has(key) || value === undefined) continue;
      clean[key] = value;
      count += 1;
    }
    return count > 0 ? { filter: clean, error: null } : { filter: null, error: null };
  }

  const split = splitTopLevelPairs(trimmed);
  if (!split.ok) {
    return { filter: null, error: split.error };
  }

  const result: Record<string, unknown> = {};
  let count = 0;

  for (let i = 0; i < split.segments.length; i += 1) {
    const rawSegment = split.segments[i] ?? "";
    const segment = rawSegment.trim();
    if (!segment) {
      // Allow a single trailing comma after at least one valid pair (e.g. "project=billing, ").
      if (i === split.segments.length - 1 && count > 0) continue;
      return {
        filter: null,
        error: "Expected key=value pairs separated by commas (e.g. project=billing, env=prod).",
      };
    }

    const eqIndex = findUnquotedEquals(segment);
    if (eqIndex <= 0) {
      return {
        filter: null,
        error: `Expected key=value near "${segment}" (e.g. project=billing).`,
      };
    }

    const rawKey = segment.slice(0, eqIndex).trim();
    const rawVal = segment.slice(eqIndex + 1).trim();

    let key = rawKey;
    if (rawKey.startsWith("\"") || rawKey.startsWith("'")) {
      const unquoted = unquoteString(rawKey);
      if (!unquoted.ok) return { filter: null, error: unquoted.error };
      key = unquoted.value.trim();
    }
    if (!key) {
      return { filter: null, error: `Missing metadata key near "${segment}".` };
    }
    if (FORBIDDEN_METADATA_KEYS.has(key)) {
      return { filter: null, error: `Key "${key}" is not allowed in metadata filters.` };
    }
    if (!rawVal) {
      return { filter: null, error: `Missing value for "${key}" (expected ${key}=value).` };
    }

    const parsedVal = parseFilterValue(rawVal);
    if (!parsedVal.ok) {
      return { filter: null, error: parsedVal.error };
    }
    result[key] = parsedVal.value;
    count += 1;
  }

  if (count === 0) {
    return {
      filter: null,
      error: "Expected key=value pairs (e.g. project=billing) or a JSON object.",
    };
  }
  return { filter: result, error: null };
}

function jsonbContainsValue(actual: unknown, expected: unknown): boolean {
  if (expected === null || typeof expected !== "object") {
    return actual === expected;
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) return false;
    return expected.every((expectedItem) =>
      actual.some((actualItem) => jsonbContainsValue(actualItem, expectedItem)),
    );
  }
  if (!isPlainObject(actual)) return false;
  for (const [key, expectedVal] of Object.entries(expected as Record<string, unknown>)) {
    if (expectedVal === undefined) continue;
    if (!Object.prototype.hasOwnProperty.call(actual, key)) return false;
    if (!jsonbContainsValue(actual[key], expectedVal)) return false;
  }
  return true;
}

/**
 * Client-side implementation of Postgres JSONB `@>` containment semantics:
 * - `null` or empty filter matches everything (`true`).
 * - Missing or non-object metadata fails any non-empty filter (`false`).
 * - Every own non-undefined key in `filter` must exist on `metadata` and contain
 *   the expected value (recursive for objects/arrays, strict `===` for scalars).
 */
export function matchesClientMetadata(
  metadata: Record<string, unknown> | undefined,
  filter: Record<string, unknown> | null,
): boolean {
  if (!filter) return true;
  const entries = Object.entries(filter).filter(([, value]) => value !== undefined);
  if (entries.length === 0) return true;
  if (!metadata || !isPlainObject(metadata)) return false;
  return entries.every(
    ([key, expected]) =>
      Object.prototype.hasOwnProperty.call(metadata, key) &&
      jsonbContainsValue(metadata[key], expected),
  );
}

/**
 * Extract clean `[key, displayValue]` pairs for rendering metadata chips,
 * hiding internal Trove system keys and underscore-prefixed keys.
 */
export function displayableMetadataEntries(
  metadata: Record<string, unknown> | undefined,
): Array<[string, string]> {
  if (!metadata || !isPlainObject(metadata)) return [];
  const entries: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(metadata)) {
    if (!key || key.startsWith("_") || INTERNAL_METADATA_KEYS.has(key)) continue;
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed) entries.push([key, truncateDisplay(trimmed)]);
    } else if (typeof value === "number") {
      if (Number.isFinite(value)) entries.push([key, String(value)]);
    } else if (typeof value === "boolean") {
      entries.push([key, String(value)]);
    } else if (Array.isArray(value)) {
      if (value.length === 0) continue;
      const allPrimitive = value.every(
        (item) => typeof item === "string" || typeof item === "number" || typeof item === "boolean",
      );
      const formatted = allPrimitive ? value.map((item) => String(item)).join(", ") : JSON.stringify(value);
      if (formatted && formatted.trim()) {
        entries.push([key, truncateDisplay(formatted.trim())]);
      }
    } else if (isPlainObject(value)) {
      if (Object.keys(value).length === 0) continue;
      entries.push([key, truncateDisplay(JSON.stringify(value))]);
    }
  }
  return entries;
}

function parsePairValue(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (trimmed === "null") return null;
  if (trimmed.startsWith("\"") && trimmed.endsWith("\"") && trimmed.length >= 2) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed;
    } catch {
      // Fall through to raw trimmed string.
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    const unquoted = unquoteString(trimmed);
    if (unquoted.ok) return unquoted.value;
  }
  if (FINITE_NUMBER_RE.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isFinite(num)) return num;
  }
  if (
    (trimmed.startsWith("[") && trimmed.endsWith("]")) ||
    (trimmed.startsWith("{") && trimmed.endsWith("}"))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      // Fall through to raw trimmed string.
    }
  }
  return trimmed;
}

/**
 * Convert UI key/value metadata rows into a clean metadata object for uploads
 * or writes. Trims keys, skips empty/forbidden keys, parses scalar & JSON values,
 * and returns `undefined` when no valid pairs remain.
 */
export function buildMetadataFromPairs(
  pairs: Array<{ key: string; value: string }>,
): Record<string, unknown> | undefined {
  const result: Record<string, unknown> = {};
  let count = 0;
  for (const pair of pairs) {
    const key = pair.key.trim();
    if (!key || FORBIDDEN_METADATA_KEYS.has(key)) continue;
    result[key] = parsePairValue(pair.value);
    count += 1;
  }
  return count > 0 ? result : undefined;
}

/** Format an active metadata filter into a compact human-readable label for pills. */
export function formatMetadataFilterSummary(filter: Record<string, unknown> | null): string {
  if (!filter) return "";
  return Object.entries(filter)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => {
      if (typeof value === "string") {
        return /\s|,|=/.test(value) ? `${key}=${JSON.stringify(value)}` : `${key}=${value}`;
      }
      return `${key}=${JSON.stringify(value)}`;
    })
    .join(", ");
}
