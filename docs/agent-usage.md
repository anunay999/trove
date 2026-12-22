# How Agents Use Trove

> **Trove is a working memory graph, not an end-of-day diary.**
> Load context before you start, save short facts as decisions happen, link them to topics, cite your sources, and supersede outdated beliefs instead of deleting history.

This playbook works for **any LLM or MCP client** (Claude Code, Claude Desktop, Cursor, Codex, claude.ai, or custom HTTP agents). Companion skills (`npx skills add anunay999/trove -g`) are optional — Trove ships this same guidance directly over MCP.

**Related docs:** [Quickstart](quickstart.md) · [Recipes](recipes.md) · [MCP Setup & Tools](mcp.md) · [REST API Reference](agent-api.md) · [Team Workspaces](workspaces.md) · [Architecture & Internals](architecture.md)

---

## The Mental Model (30 Seconds)

Trove separates **raw evidence** from **distilled knowledge**:

| Concept | What it is | Primary tool | Everyday example |
|---|---|---|---|
| **Source** | Raw long-form material (docs, transcripts, PDFs, images) | `ingest` | Meeting transcript, RFC, screenshot, email paste |
| **Memory Node** | Short, distilled fact, decision, or pattern | `remember` | "Annual plans are refundable within 14 days" |
| **Edge** | Typed relationship between two nodes | `connect` | `refund-policy` → `part_of` → `billing` |
| **Context Pack** | Token-budgeted brief with inline citations | `recall` | Answer to "How do we handle annual plan refunds?" |
| **Full Note** | Complete body + metadata + cited sources | `read` | Open `billing-pricing-rules` end to end |
| **Exact Match** | Fast string/regex lookup across notes & sources | `grep` | Ticket `INV-1042`, error `ECONNRESET`, flag name |

**Core rule:** *Beliefs are small and linked. Evidence is large and citable. A `recall` pack is a brief, not a dump.*

---

## The Session Loop

```text
1. ORIENT    Load the memory index or call orient / recall before re-deriving
2. WORK      Do the task using what you loaded
3. CAPTURE   Save distilled facts as they land (ingest long docs → remember short notes)
4. LINK      Attach each new note to a project or topic hub
5. CORRECT   Revise or supersede outdated beliefs — never erase history
6. REPORT    Tell report_outcome which recalled notes helped or misled
7. CLOSE     Leave a handful of sharp, linked notes (never one mega "session notes" blob)
```

**Agents that run with no person present** follow the same loop. Where this guide says to ask, propose to or tell the user, leave the thing unchanged and record or report it instead.

### Start Every Session With Context

The #1 memory failure is an agent that simply forgets to look. Trove gives agents fast, zero-LLM ways to orient at startup:

- **MCP server instructions & `trove://doctrine`** — delivered automatically on connect (or read via `resources/read`).
- **`trove://index`** (or `GET /v1/index?format=text` / `npm run cli -- index`) — a compact, deterministic map of your hubs, entity pages, and recent notes (capped at 200 lines).
- **`orient` tool / `trove://workspace-guide`** — live workspace primer with top hub slugs, active conventions, and starter hints.

For Claude Code, you can inject the memory index automatically via a `SessionStart` hook in `.claude/settings.json`:

```json
{
  "hooks": {
    "SessionStart": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "curl -sf -H \"Authorization: Bearer $TROVE_KEY\" https://mytrove.in/v1/index?format=text || true"
          }
        ]
      }
    ]
  }
}
```

*(Keep `$TROVE_KEY` in your shell environment, never hard-coded in the JSON file.)*

---

## 1. Reading Memory: Pick the Right Tool

Choose the retrieval tool based on the shape of your question:

| What you're looking for | Tool to call | Example |
|---|---|---|
| An exact ID, error, port, or config key | **`grep`** (then `read` if needed) | `INV-1042`, `ECONNRESET`, `TROVE_WAITLIST` |
| A note whose name/slug you already know | **`read`** | `billing-pricing-rules` |
| An open-ended question | **`recall`** (default `tokenBudget: 8000`) → `read` if thin | "How do we handle refunds for annual plans?" |
| What a fact or link looked like in the past | **`read`** or **`neighborhood`** with `asOf` | Fact snapshot or edges as of `2026-01-15T00:00:00Z` |

### Practical Tips for Reading

- **Ask `recall` in plain language** (`"How do we handle refunds for annual plans?"`), not stripped keyword soup (`"refund annual plan"`).
- **Filter with `metadata` only to cut noise.** Recall without a filter first: a filter silently hides every note that lacks the tag. Both `recall` and `grep` accept a `metadata` filter (e.g. `{ "project": "billing" }` or `{ "filename": "q3-plan.pdf" }`) that matches against both `node.metadata` and linked `source.metadata`.
- **Use inline `sources` provenance.** `recall` and `read` automatically return a hydrated `sources` map (`title`, `uri`, `kind`, `metadata`, etc.) and render source titles/URIs directly in the `recall` context pack — no extra lookup calls needed.
- **Present belief vs. history:** `recall` always answers from **present belief** (it rejects `asOf`). For historical snapshots, call `read` or `neighborhood` with `asOf`.
- **Act on `weakMatch`.** `weakMatch: true` means recall found no note that covers the question. A `metadata` filter hides everything outside it, so retry without the filter first. If it is still true and no returned note plainly answers, say there is no prior record.
- **Report the outcome.** `recall` returns a `receiptId` when receipts are enabled. After acting, pass it to `report_outcome` with the notes that helped or misled. This nudges future ranking; it never hides a note.

---

## 2. Writing Memory: `ingest` → `remember` → `connect`

### Sources vs. Memory Nodes

| Tool | What it stores | Findable by `recall`? | When to use |
|---|---|---|---|
| **`ingest`** | Raw document split into addressable text spans | No (evidence layer) | Meeting transcripts, long docs, pasted logs, uploaded files |
| **`remember`** | Short, distilled note (fact, decision, pattern) | **Yes** | Decisions, policies, owners, gotchas, procedures |

**For long material (meetings, docs, transcripts):**

```text
1. ingest({ title: "Billing Sync 2026-04-10", kind: "transcript", contentText: "..." })
2. remember 3–7 short notes citing quotes from that source
3. connect each note to a topic hub (e.g. "billing")
```

**For a single durable fact discovered mid-session:**

```json
{
  "title": "Deploy freezes start Friday noon UTC",
  "type": "decision",
  "summary": "Production deploys pause Friday 12:00 UTC until Monday 08:00 UTC unless approved by on-call.",
  "metadata": { "project": "platform", "area": "release" },
  "links": [{ "toSlug": "release-process", "predicate": "part_of" }],
  "inferred": true
}
```

### What to Save (and What to Skip)

| Node `type` | Good examples |
|---|---|
| `decision` | "Annual plans are refundable within 14 days" |
| `claim` | "Customer success owns churn emails" |
| `pattern` | "Always confirm target environment before running migrations" |
| `project` | Launch goals, owners, and open questions |
| `task` | Work items that must survive across sessions |

- **Prefer 5 small linked notes** over one giant "Notes from today" dump.
- **Skip** casual chatter, raw code already in git, and unverified speculation.
- **Tag with `metadata`** (`project`, `repo`, `area`, `team`, etc.) so future `recall` and `grep` calls can filter cleanly.
- **Date old facts.** When you load history after the fact, set `eventTime` on `remember` (and `occurredAt` on `ingest`) to when it happened. Otherwise it counts as new today.
- **Cite evidence cleanly:** Pass `{ "quote": "exact words from the source" }` in `evidence` (or a served `textUnitId`). If a note is pure agent synthesis with no raw source, pass `inferred: true` and note it in the summary.
- **Check `similar` on `remember`:** `remember` automatically updates an existing note on an exact title/slug match, and returns close near-matches in `similar`. If a near-match is the same concept, re-call `remember` with its `slug` instead of creating a duplicate.

---

## 3. Updating & Superseding Beliefs

Trove never silently erases history. When reality changes, record the change on the record:

| Situation | What to do |
|---|---|
| A note's wording or value changed | Call `remember` with the same `slug` (creates a new revision) |
| One note replaces another | Call `connect` with `predicate: "supersedes"` |
| A link is outdated | Call `connect` with `supersedesEdgeId` (expires the old edge atomically) |
| A belief is no longer true | Call `forget` (`query` previews first; explicit `slugs`/`nodeIds`/`edgeIds` apply immediately) |
| You retired a note by mistake | Call `forget` with `restore: true` and `nodeIds` |

> **Tip:** If a note revision changes a fact that older citations still contradict, `remember` flags them in `evidenceStale` so you can attach the newer supporting quote.

---

## 4. Personal (`mine`) vs. Shared (`team`) Spaces

In a single-user setup, all notes live in your personal space automatically. When working inside a **team workspace** (an organization), every member has two spaces:

- **`mine` (private space):** Personal preferences, scratch context, drafts, and private credentials. Nobody else in the org can see it.
- **`team` (shared workspace):** Company decisions, runbooks, architecture, and project state that every teammate's agents should recall.

How agents work with spaces:

1. **Choose `space: "mine"` or `space: "team"` on writes.** In a team workspace, `remember` and `ingest` require an explicit `space` so private information isn't leaked accidentally. When unsure, choose `mine`.
2. **Reads merge both spaces.** `recall` searches your `mine` space and the `team` space together and labels each result (`MINE` vs. `TEAM`). If they disagree, surface both to the user instead of guessing.
3. **Promote private notes safely.** Use `shareable` to list private candidates, show them to the user, and call `share` on approved notes (or `unshare` to move them back). Writes to `team` are automatically scanned for secrets/credentials and blocked if a leak is detected.

See [docs/workspaces.md](workspaces.md) for the full team workspace model.

---

## 5. Common Session Patterns

### Looking up a policy or convention
1. `grep "refund"` or `read("billing-pricing-rules")`
2. Answer with the note slug and source cited
3. If the policy changed during the conversation → `remember` the update on the same `slug`

### Processing a meeting or design doc
1. `ingest` the full transcript or doc
2. `remember` 3–7 focused decisions/facts citing quotes from the ingested text
3. `connect` each note to its project/topic hub

### Answering an open question
1. `recall("What is our plan for mobile onboarding?")` (optionally with `metadata` filter)
2. If `weakMatch` is true, retry without the filter; if it is still true and no returned note plainly answers, say there is no prior record
3. If the top hit is truncated (`contentTruncated: true`), call `read` on its slug
4. Answer with note names and source citations
5. After acting, call `report_outcome` with the `receiptId`
6. If you synthesized a reusable conclusion → `remember` it back

### Wrapping up a session
1. Save only durable decisions, facts, and gotchas as separate linked notes
2. Revise any existing notes whose details changed
3. Optionally `ingest` a brief session summary as evidence for the notes you created

---

## Keeping the Graph Healthy

- **Link every new note** to at least one hub — graph expansion only traverses existing edges.
- **Keep summaries crisp** — `recall` briefs lean on titles and summaries; `read` opens full bodies.
- **Background Dreaming** (optional, `TROVE_DREAM=1` or `enqueue_job` with kind `dream`) periodically reconciles stale supersessions, flags contradicting sources, and compiles hub pages automatically.
- **Built-in MCP Prompts:** Clients can invoke `trove-recall`, `trove-remember`, `trove-session`, or `trove-curate` (guided cleanup of duplicates, orphans, and stale links).

For the internals behind hybrid search, ACT-R activation scoring, temporal reweighting, write reconciliation, and Dreaming, see **[docs/architecture.md](architecture.md)**.

---

## Quick Checklist (10 Invariants)

1. Load memory before re-deriving.
2. Route by query shape: exact string → `grep`, known slug → `read`, open question → `recall`.
3. `ingest` raw documents; `remember` distilled beliefs.
4. Write when a truth lands, not only at the end of the day.
5. Prefer several small linked notes over one mega-blob.
6. Supersede or revise; never delete history.
7. Cite source quotes or explicitly mark `inferred: true`.
8. Check `similar` on `remember` to prevent duplicates.
9. Name note slugs and sources in your answers.
10. In teams, pick `mine` vs. `team` deliberately (when unsure, use `mine`).

---

## Optional System-Prompt Blurb

If your MCP host ignores server `instructions`, paste this short block into your system prompt (or pin `trove://doctrine`):

```text
You have Trove (a shared working memory graph). Use it continuously, not as an end-of-day diary.

LOOP: orient at the start → recall → work → remember → report_outcome with recall's receiptId.
- weakMatch: true, even without a metadata filter, and no returned note plainly answers → say there is no prior record.
- No person present → leave alone anything that needs a person's OK, and report it.

READ before reinventing:
- Exact IDs, error strings, flags → grep, then read if needed
- Known note slug → read
- Open questions → recall (tokenBudget ~8000, optional metadata filter), then read if thin
- Past state → read or neighborhood with asOf

WRITE as decisions and facts land:
- Long docs/transcripts → ingest first, then remember 3–7 short notes citing quotes + links
- Single fact → remember with type, summary, metadata, and links to a hub
- Corrections → revise same slug, connect with supersedesEdgeId, or forget (never delete)
- Always check remember's `similar` list to avoid duplicates; in a team, choose space: "mine" or "team".
```
