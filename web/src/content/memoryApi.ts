import { POLICY } from "./policy.js";

// Example IDs are deliberately shortened. Only the request snippets are executable.
const [original, updated] = POLICY;
const title = "Annual refund window";
const query = "What is the annual refund window?";
const nodeId = "5b8e0...600f";
const sourceId = "8502a...49f2";
const thenRevisionId = "339fa...8d7f";

function request(path: string, body?: object) {
  const line = " \\\n  ";
  const url = `curl -fsS "https://mytrove.in/v1/${path}"`;
  const auth = '-H "Authorization: Bearer $TROVE_API_KEY"';
  if (!body) return [url, auth].join(line);
  const json = JSON.stringify(body, null, 2);
  // Shell variables in the historical read come from the caller's own receipt.
  const data = path === "read" ? `--data-binary @- <<JSON\n${json}\nJSON` : `-d '${json}'`;
  return [url, auth, "-H 'Content-Type: application/json'", data].join(line);
}

function ingest(term: typeof original) {
  return request("ingest", { kind: "paste", title: term.title, contentText: term.quote });
}

function remember(term: typeof original) {
  return request("remember", { title, summary: term.quote, evidence: [{ quote: term.quote }] });
}

export const updatePolicy = [ingest(updated), remember(updated)].join(" &&\n");

export const operations = [
  {
    id: "ingest", label: "Ingest", heading: "Ingest a source",
    note: "Start with an empty test space. This example traces changes to one policy. To keep both policies available, save separate notes and filter by policy group on recall.",
    command: ingest(original),
    status: "201 Created",
    response: { source: { id: sourceId, title: original.title } },
  },
  {
    id: "remember", label: "Remember", heading: "Remember a fact",
    note: "Run Ingest first. Save the refund window with the exact quote so Trove can match it to the source. Check for rejected or stale evidence.",
    command: remember(original),
    status: "201 Created",
    response: { action: "created", complete: true, node: { title, id: nodeId } },
  },
  {
    id: "recall", label: "Recall", heading: "Recall memory",
    note: "After Ingest and Remember, ask for the policy. Save receiptId as RECEIPT_ID before updating the terms. Receipts must be enabled for this example.",
    command: request("recall", { query, bodies: true }),
    status: "200 OK",
    response: {
      atoms: [{ node: { summary: original.quote }, provenance: "citation" }],
      sources: { [sourceId]: { title: original.title } },
      receiptId: "rcpt_...be52",
    },
  },
  {
    id: "receipts", label: "Receipt", heading: "Inspect a receipt",
    note: "After applying the 14-day update, use the original RECEIPT_ID from Recall. The response lists changed revision IDs. Unchanged notes are absent from revisedSince.",
    command: request("receipts/${RECEIPT_ID}"),
    status: "200 OK",
    response: {
      receipt: { query, asOf: "2026-12-19T05:34:07.279Z" },
      revisedSince: [{ nodeId, title, thenRevisionId, nowRevisionId: "f1588...54bb" }],
    },
  },
  {
    id: "read", label: "Read", heading: "Read the earlier policy",
    note: "Set NODE_ID from revisedSince[0].nodeId and AS_OF from receipt.asOf. Compare revisionId with thenRevisionId. Omit asOf to read the current summary. Evidence can contain quotes from both versions.",
    command: request("read", { nodeId: "${NODE_ID}", asOf: "${AS_OF}" }),
    status: "200 OK",
    response: { node: { summary: original.quote, revisionId: thenRevisionId } },
  },
] as const;
