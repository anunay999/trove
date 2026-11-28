/**
 * Find and scrub secrets already stored in a Trove database.
 *
 * `remember` and `ingest` refuse secrets now (spaces.ts), but older writes,
 * vault imports and operator scripts got in before that. This module walks
 * every place a note's or a source's words live — revisions, the node row,
 * sources, text units and chunks, annotation selectors (a W3C quote copies the
 * cited words), the event log's before/after snapshots, job payloads and saved
 * views — and reports each likely secret by location: table, row, field (a
 * JSON path inside jsonb), kind and character span. Never the value.
 *
 * Redaction is the one sanctioned exception to "never delete": each span is
 * overwritten with a marker of the SAME LENGTH that says a secret was removed
 * and when. Equal length keeps every text unit's char offsets into its source
 * valid, and with them every TextQuoteSelector anchored on those offsets.
 * Hashes are recomputed and embeddings derived from the old text are dropped
 * so the maintenance job re-embeds the scrubbed text. Slugs are reported, not
 * rewritten: a slug is an address other notes link by.
 *
 * Postgres only: it is an operator tool for the hosted database, run with
 * DATABASE_URL (scripts/secrets.ts). Admin-only by construction.
 */
import type pg from "pg";
import { chunkEmbeddingInput } from "./chunking.js";
import { sha256 } from "./graphCore.js";
import { findSecrets } from "./spaces.js";

export type SecretLocation = {
  table: string;
  id: string;
  /** Column, or column plus JSON path inside a jsonb column (`selector.exact`). */
  field: string;
  label: string;
  start: number;
  end: number;
  ownerId: string | null;
  nodeId?: string;
  sourceId?: string;
};

type Target = {
  table: string;
  text: string[];
  json: string[];
  /** Column that holds the owning user/space, or a join that yields `owner_id`. */
  owner: string;
  from: string;
  nodeColumn?: string;
  sourceColumn?: string;
  /** content_sha256 as the writer computed it, from the row's (redacted) text columns. */
  hash?: (row: Record<string, string | null>) => string;
  /** embedding.owner_table for rows whose vectors derive from this text. */
  embeddingTable?: string;
};

const TARGETS: Target[] = [
  { table: "node", from: "node t", owner: "t.owner_id", text: ["title", "summary", "slug"], json: ["metadata"], nodeColumn: "id", embeddingTable: "node" },
  {
    table: "node_revision",
    from: "node_revision t join node n on n.id = t.node_id",
    owner: "n.owner_id",
    text: ["title", "summary", "content"],
    json: ["frontmatter"],
    nodeColumn: "node_id",
    hash: (row) => sha256(row.content ?? ""),
    embeddingTable: "node_revision",
  },
  { table: "source", from: "source t", owner: "t.owner_id", text: ["title", "uri", "content_text"], json: ["metadata"], sourceColumn: "id", hash: (row) => sha256(row.content_text ?? ""), embeddingTable: "source" },
  { table: "text_unit", from: "text_unit t", owner: "t.owner_id", text: ["text"], json: ["metadata"], sourceColumn: "source_id", hash: (row) => sha256(row.text ?? ""), embeddingTable: "text_unit" },
  { table: "text_chunk", from: "text_chunk t", owner: "t.owner_id", text: ["context_prefix", "text"], json: [], sourceColumn: "source_id", hash: (row) => sha256(chunkEmbeddingInput({ contextPrefix: row.context_prefix ?? "", text: row.text ?? "" })), embeddingTable: "text_chunk" },
  { table: "annotation", from: "annotation t", owner: "t.owner_id", text: [], json: ["selector", "body"], nodeColumn: "node_id", sourceColumn: "source_id" },
  { table: "graph_event", from: "graph_event t", owner: "t.owner_id", text: [], json: ["before", "after"] },
  { table: "graph_job", from: "graph_job t", owner: "t.owner_id", text: ["error"], json: ["payload", "result"] },
  { table: "graph_view", from: "graph_view t", owner: "t.owner_id", text: ["title", "summary", "query"], json: [] },
];

/** Columns a redaction must never rewrite, even when a secret shape appears in them. */
const REPORT_ONLY = new Set(["node.slug"]);

const BATCH = 500;

/** A same-length marker: "[secret removed 2026-11-28]" padded with "*", shortened for short spans. */
export function redactionMarker(length: number, date: string): string {
  for (const marker of [`[secret removed ${date}]`, "[secret removed]", "[redacted]"]) {
    if (marker.length <= length) return marker + "*".repeat(length - marker.length);
  }
  return "*".repeat(length);
}

/** Overwrite every secret span in a text with a same-length marker. */
export function redactText(text: string, date: string): { text: string; spans: Array<{ label: string; start: number; end: number }> } {
  const spans = findSecrets(text);
  let out = text;
  for (const span of spans) {
    out = out.slice(0, span.start) + redactionMarker(span.end - span.start, date) + out.slice(span.end);
  }
  return { text: out, spans };
}

/** Walk a JSON value's string leaves (keys included in the path); report and optionally scrub. */
function walkJson(
  value: unknown,
  path: string,
  date: string,
  report: (path: string, spans: Array<{ label: string; start: number; end: number }>) => void,
): unknown {
  if (typeof value === "string") {
    const redacted = redactText(value, date);
    if (redacted.spans.length > 0) report(path, redacted.spans);
    return redacted.text;
  }
  if (Array.isArray(value)) return value.map((item, index) => walkJson(item, `${path}[${index}]`, date, report));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, walkJson(item, `${path}.${key}`, date, report)]));
  }
  return value;
}

export type SecretSweep = {
  locations: SecretLocation[];
  /** Rows whose text a redaction rewrote (0 in a scan). */
  rowsRedacted: number;
  /** Embedding rows dropped so the scrubbed text is re-embedded (0 in a scan). */
  embeddingsDropped: number;
};

/**
 * Scan (apply: false) or redact (apply: true) every target table, optionally
 * for one owner. A redaction runs in one transaction: all of it lands or none.
 */
export async function sweepSecrets(
  pool: pg.Pool,
  options: { ownerId?: string; apply: boolean; now?: Date },
): Promise<SecretSweep> {
  const date = (options.now ?? new Date()).toISOString().slice(0, 10);
  const client = await pool.connect();
  const locations: SecretLocation[] = [];
  let rowsRedacted = 0;
  let embeddingsDropped = 0;
  try {
    if (options.apply) await client.query("begin");
    for (const target of TARGETS) {
      const columns = [
        "t.id::text as id",
        `${target.owner}::text as owner_id`,
        ...(target.nodeColumn ? [`t.${target.nodeColumn}::text as node_ref`] : []),
        ...(target.sourceColumn ? [`t.${target.sourceColumn}::text as source_ref`] : []),
        ...target.text.map((column) => `t.${column}`),
        ...target.json.map((column) => `t.${column}`),
      ];
      let after = "";
      for (;;) {
        const rows = await client.query(
          `select ${columns.join(", ")} from ${target.from}
           where t.id::text > $1 and ($2::uuid is null or ${target.owner} = $2::uuid)
           order by t.id::text limit ${BATCH}`,
          [after, options.ownerId ?? null],
        );
        if (rows.rows.length === 0) break;
        for (const row of rows.rows) {
          const base = {
            table: target.table,
            id: String(row.id),
            ownerId: row.owner_id ? String(row.owner_id) : null,
            ...(row.node_ref ? { nodeId: String(row.node_ref) } : {}),
            ...(row.source_ref ? { sourceId: String(row.source_ref) } : {}),
          };
          const updates = new Map<string, unknown>();
          for (const column of target.text) {
            const value = row[column];
            if (typeof value !== "string") continue;
            const redacted = redactText(value, date);
            for (const span of redacted.spans) locations.push({ ...base, field: column, ...span });
            if (redacted.spans.length > 0 && !REPORT_ONLY.has(`${target.table}.${column}`)) updates.set(column, redacted.text);
          }
          for (const column of target.json) {
            const value = row[column];
            if (value === null || value === undefined) continue;
            let found = false;
            const scrubbed = walkJson(value, column, date, (path, spans) => {
              found = true;
              for (const span of spans) locations.push({ ...base, field: path, ...span });
            });
            if (found) updates.set(column, JSON.stringify(scrubbed));
          }
          if (options.apply && updates.size > 0) {
            const assignments = [...updates.keys()].map((column, index) =>
              `${column} = $${index + 2}${target.json.includes(column) ? "::jsonb" : ""}`);
            const values = [...updates.values()];
            if (target.hash && target.text.some((column) => updates.has(column))) {
              const after = Object.fromEntries(target.text.map((column) => [column, (updates.get(column) as string | undefined) ?? row[column] ?? null]));
              assignments.push(`content_sha256 = $${values.length + 2}`);
              values.push(target.hash(after));
            }
            await client.query(`update ${target.table} set ${assignments.join(", ")} where id = $1`, [row.id, ...values]);
            rowsRedacted += 1;
            if (target.embeddingTable) {
              const dropped = await client.query(
                "delete from embedding where owner_table = $1 and owner_id = $2",
                [target.embeddingTable, row.id],
              );
              embeddingsDropped += dropped.rowCount ?? 0;
            }
          }
        }
        after = String(rows.rows[rows.rows.length - 1]!.id);
      }
    }
    if (options.apply) await client.query("commit");
  } catch (error) {
    if (options.apply) await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
  return { locations, rowsRedacted, embeddingsDropped };
}
