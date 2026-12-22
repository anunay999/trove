# Recipes

Worked examples to copy and edit. Each one is only data and tool calls. Nothing here is a built-in feature, a preset or a recommended default, so change the names, kinds and rules to fit your work.

For the ideas behind the calls, read [How Agents Use Trove](agent-usage.md).

---

## An agent that reviews changes and learns from the result

The agent looks up past decisions and lessons before it reviews a change. When the result of the review is known, it reports which notes helped and saves what it learned.

Connect the agent over HTTP with a token that has `graph:read` and `graph:write` (see [MCP setup](mcp.md)). In a team, add `"space": "team"` to `configure_policy`, `ingest` and `remember` if teammates should share the notes. Only a team admin can change the team policy.

### 1. Set the workspace policy once

Call `configure_policy`:

```json
{
  "policy": {
    "enforcement": "nudge",
    "kinds": {
      "decision": {
        "baseType": "decision",
        "description": "A choice someone made, with the reason.",
        "requireCitation": true
      },
      "convention": {
        "baseType": "pattern",
        "description": "How we usually do something.",
        "requireCitation": true
      },
      "lesson": {
        "baseType": "pattern",
        "description": "Something a past review taught us.",
        "requireCitation": true
      }
    },
    "rules": [
      "Cite the review or discussion each note comes from.",
      "Put one area name from the area map in metadata.area.",
      "Save a lesson when the result is known, not when it is first suggested."
    ]
  }
}
```

- `nudge` warns and still saves. `strict` rejects a write that breaks the policy.
- The workspace primer that agents read shows at most 5 kinds and 4 rules, and cuts each rule at about 84 characters. Keep rules few and short.
- A kind cannot require a metadata field. If every note needs an `area`, check that in your own code before calling `remember`.

### 2. Create one hub for the notes

Call `remember`:

```json
{
  "title": "Change reviews",
  "type": "project",
  "summary": "Decisions, conventions and lessons used when reviewing changes."
}
```

### 3. Save a lesson with its source

Store the raw text first. Call `ingest`:

```json
{
  "kind": "paste",
  "title": "Review of the partial refund change",
  "contentText": "The refund total was wrong when an order was refunded in two parts. Every change to refunds needs a test that refunds one order twice.",
  "metadata": { "area": "billing" },
  "occurredAt": "2026-03-04T10:00:00Z"
}
```

Then call `remember`, quoting that text:

```json
{
  "title": "Refund changes need a two-part refund test",
  "kind": "lesson",
  "summary": "Test every refund change by refunding one order twice. A past change got the total wrong.",
  "evidence": [
    { "quote": "Every change to refunds needs a test that refunds one order twice." }
  ],
  "metadata": { "area": "billing" },
  "links": [{ "toSlug": "change-reviews", "predicate": "part_of" }],
  "eventTime": "2026-03-04T10:00:00Z"
}
```

`occurredAt` and `eventTime` say when it happened. Set them when you load old reviews; leave them out for something that happened just now.

### 4. Recall before reviewing

First recall without a filter, so a deciding note that nobody tagged can still turn up. Add a filter only if that brings back too much from other areas. This recipe can use one because its own code tags every note.

To filter, turn the changed files into an area. A `metadata` filter matches exact values, not paths or prefixes, so keep the map in your own code:

```json
{
  "src/billing/": "billing",
  "src/login/": "accounts"
}
```

Then call `recall`, once for each area the change touches:

```json
{
  "query": "How should we test a refund change?",
  "metadata": { "area": "billing" }
}
```

Ask a short question in the words your notes use. On a server without embeddings, `weakMatch` depends only on shared words, so a long question can be marked weak even when the right note comes back.

Keep the `receiptId` from the response with the review. You need it in step 5.

If nothing in memory answers the question, `weakMatch` is `true`:

```json
{
  "query": "Which fonts do we use on printed posters?"
}
```

If you used a filter, retry without it first, because a wrong area name also gives `weakMatch: true`. If it is still true and no returned note plainly answers, say there is no prior record and review the change on its own merits.

### 5. Report the outcome

When you know how the review went, call `report_outcome`:

```json
{
  "receiptId": "<receiptId from step 4>",
  "helped": ["refund-changes-need-a-two-part-refund-test"],
  "note": "The missing test was added before the change went in."
}
```

Use `misled` for a note that pointed the wrong way. Only notes returned by that recall are accepted. If the review taught you something new, go back to step 3.

### What stays in your own code

Trove stores the notes and reports facts about them. These choices are yours:

- **Who outranks whom.** Put an owner in `metadata` if you need one, and decide in your code whose decision wins.
- **Blocking on a decision.** `recall` returns the note. Your code decides whether it stops a change or only adds a comment.
- **Hiding a note that misled.** An outcome moves a note a little in the ranking and never hides it. Keep your own skip list, or call `forget` if the note is wrong.
- **Notifications.** Your code tells people when a decision is challenged or a note misleads.
