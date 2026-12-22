---
name: trove-recall
description: Use when a question should be answered from the Trove memory graph rather than re-derived - prior projects, decisions, system knowledge, preferences, "what was I working on". Routes grep → read → recall by query shape (exact string, known slug, open question), synthesizes with citations, and remembers non-trivial answers back so exploration compounds.
---

# trove-recall

> Good answers don't disappear into chat history — they become graph atoms.
> Exact lookup and full-page read first; `recall` is for open questions.

## When to use

- A factual question about anything previously ingested or remembered.
- A synthesis ("compare X and Y", "state of Z", "what am I working on").
- A recommendation grounded in the user's own context.

When **not** to use:

- The answer is in the current working directory's code — read it directly.
- Fresh research with no coverage — research first, then offer `trove-ingest`.

## Process

### Step 1 — pick the retrieval tool (order matters)

| Query shape | Tool | Notes |
|---|---|---|
| **Exact string** — ticket id, product code, error text, config key, email | `grep { pattern }` | Prefer over `recall`. Example: `INV-1042`, `ECONNRESET`. Then `read` if you need the full note. |
| **Known note** — you have the name (`billing-pricing-rules`, `onboarding-checklist`) | `read { slug }` | Full body. Do not rely on a short pack alone. |
| **Open question** — "how do we handle refunds?", "what's the plan for mobile?" | `recall { query, metadata? }` | Default `tokenBudget` **8000**. Phrase as a real question. |

- The `recall` pack is a **brief**, not always the whole note.
- If the top hit is right but thin → **`read` that slug**.
- Never use `recall` for a lone ticket id or error string.
- **Recall without a filter first.** A `metadata` filter, e.g. `{ "project": "billing" }`, silently hides every note that lacks that exact tag, even the one that decides the question. Filter only to cut noise, or when you know every note carries the tag. It does not match path prefixes or similar words.
- **`weakMatch: true` → probably no note answers this.** If you used a filter, retry without it: the filter may have hidden the answer. Still true: check the top note. A wordy question can be marked weak even when the right note came back. If no note plainly answers, say there is no prior record. Do not stretch a lead into an answer.

### Step 2 — drill down (only if needed)

- `read { id | slug }` for full body + evidence, or a raw source document by source id.
- `neighborhood { nodeId, depth, asOf? }` when structure or belief history matters.
- Time travel lives on `read { asOf }` and `neighborhood { asOf }` only; `recall` answers from present belief and rejects `asOf`.
- But do put the time in the **question**: `recall` parses phrases like "in January", "since March", "last week" and "currently" out of the query and ranks toward facts that were true then. When it understands one it reports it as `temporalScope` on the pack — echo that label ("as of January 2026") in your answer. Event-relative phrasings ("before the migration") are not parsed; resolve those yourself, then `read`/`neighborhood` with `asOf`.

### Step 3 — synthesize

- Lead sentence answers the question.
- Cite node titles/slugs for every non-trivial claim.
- Surface gaps explicitly; offer `trove-ingest` for missing coverage.
- Surface contradictions with both citations; recommend `trove-lint`.

### Step 4 — file the answer back (when non-trivial)

- Synthesis across several atoms → `remember { type: "claim" | "decision" | "pattern", title, summary, evidence, links }` citing the atoms it drew from.
- Plain fact lookup → nothing to file.

### Step 5 — report the outcome

Once you have acted on the answer and know how it went:

```
report_outcome { receiptId, helped: [slug], misled: [slug] }
```

- `receiptId` comes from the `recall`. Only notes in that recall are accepted. Leave out notes that made no difference.
- A `misled` report only lowers ranking a little. If the note is wrong, correct it with `trove-remember` too.

### Step 6 — confirm

One-sentence recap; note anything remembered back.

## Anti-patterns

- **Don't** call `recall` for an exact identifier — use `grep`.
- **Don't** answer a known runbook from a thin pack — `read` the slug for the full body.
- **Don't** chain grep→read→read→neighborhood when one well-chosen `recall` already answers an open question.
- **Don't** report `helped` for a note just because it was returned.
- **Don't** dump the raw context pack on the user. Synthesize.
- **Don't** remember trivial lookups back into the graph.
