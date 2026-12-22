import { z } from "zod";
import {
  annotateInputSchema,
  createViewInputSchema,
  deleteViewInputSchema,
  enqueueJobInputSchema,
  eventFeedInputSchema,
  forgetInputSchema,
  shareInputSchema,
  shareableInputSchema,
  grepInputSchema,
  ingestInputSchema,
  linkInputSchema,
  listViewsInputSchema,
  listJobsInputSchema,
  neighborhoodInputSchema,
  projectInputSchema,
  readAnyInputSchema,
  readViewInputSchema,
  recallInputSchema,
  rememberInputSchema,
  runJobInputSchema,
  SPACE_RULES,
} from "./contracts.js";
import type { TroveScope } from "./auth.js";
import { reportOutcomeInputSchema } from "./receipts.js";
import { workspacePolicySchema } from "./workspacePolicy.js";
import { orientInputSchema } from "./workspacePrimer.js";

export const configurePolicyInputSchema = z.object({
  mode: z
    .enum(["merge", "replace"])
    .optional()
    .describe("How to apply `policy`: merge (default) layers onto existing workspace rules; replace overwrites."),
  policy: workspacePolicySchema
    .optional()
    .describe("Living workspace policy patch or full object (`enforcement`, `kinds`, `predicates`, `predicateAliases`, `anchors`, `rules`, `retention`, `strategies`)."),
  approveProposalId: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .optional()
    .describe("Approve a pending policy proposal by id and merge its patch into the workspace policy."),
  dismissProposalId: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .optional()
    .describe("Dismiss a pending policy proposal by id."),
  space: z
    .enum(["mine", "team"])
    .optional()
    .describe("Target space for policy changes (default: mine)."),
});

export type ConfigurePolicyInput = z.infer<typeof configurePolicyInputSchema>;

/**
 * Tool tiers gate VISIBILITY (which tools a credential is shown), not
 * execution — call-time scope checks remain the security boundary.
 *
 * - core: the everyday agent vocabulary. Visible to any credential.
 * - curator: ingestion/curation flows used by skills and power users.
 *   Visible with any write scope.
 * - operator: maintenance and sync plumbing. Visible with graph:admin only.
 */
export type ToolTier = "core" | "curator" | "operator";

/**
 * Agent-facing operating guide for Trove MCP.
 *
 * This is the single source of truth for “how to use Trove” for any LLM host
 * (Claude, Cursor, Codex, custom MCP clients). It is not a code comment only —
 * the string is served as:
 *   - MCP server `instructions` on initialize
 *   - resource `trove://doctrine` (resources/read)
 *   - body of the `trove-session` prompt
 *
 * Keep examples everyday and product-agnostic (refunds, ticket ids, owners)
 * so teams map them to their own domain. Prefer plain language over jargon.
 * Tool parameter names (slug, tokenBudget, supersedesEdgeId) stay exact so
 * agents can call tools correctly.
 *
 * Claude Code cuts server instructions at 4,096 characters (seen in 2.1.355), so rules
 * the tool descriptions do not repeat come first.
 *
 * Human-readable long form: docs/agent-usage.md
 */
export const TROVE_AGENT_DOCTRINE = `Trove is a working memory graph, not an end-of-day diary.

SESSION LOOP
1) No Live Workspace Primer loaded? Call orient.
2) Load what is already known before the work. Recall without a metadata filter first: a filter hides every note without the tag. Filter only to cut noise.
3) weakMatch: true, and no returned note plainly answers → say recall found no prior record. Never stretch a lead.
4) Work. Save, link and correct notes as you go.
5) After acting → report_outcome with recall's receiptId: which notes helped, which misled. Put note names in answers so the next agent can open them.
Saving history after the fact? Set eventTime to when it happened.
No person present? Where this guide says to propose to or tell the person, leave it as is and record or report it.

TEAMS
- In a team, remember and ingest must name a space. ${SPACE_RULES}
- One fact, one home. If remember's similar lists a team note with the same fact, revise that note (its slug, space: "team"). Save only this person's own angle in mine and link it to the team note. Never keep a copy in both.
- Private notes from before the team stay private. To move some over: shareable lists them, propose a list to the person, share only what they approve, share with keepPrivate for what they decline, unshare to take one back.
- If shareable gives a note a closestTeamNote that states the same fact, propose retiring the private note: connect from the team note to it with predicate supersedes. Only this person sees that link.
- Recall marks each note TEAM or MINE. When they disagree, tell the person instead of picking one.

READ (before reinventing something already known)
1) Exact string — a ticket id, product code, error text, setting name, email → grep, then read if you need the full note.
   Example: grep "INV-1042" or "payment failed".
2) You know the note's name — "billing-pricing-rules" → read it.
3) Open question — "how do we handle refunds?" → recall (tokenBudget ~8000).
   If the top hit is right but the brief is thin → read that note.
Ask recall a full question, not keywords.

WRITE (when it becomes true, not only at the end)
- Long material (notes, doc, paste) → ingest first, then remember 3–7 short notes that cite those spans, then connect each to a project or topic.
  Example: ingest the pricing call notes → remember "annual plans are not refundable after 14 days" → connect to billing.
- One fact or decision → remember with a clear title + summary + links.
  Example: "No production deploys after Friday noon".
- Prefer several small linked notes over one "notes from today" blob.
- remember updates an existing note when the title/slug matches exactly. ALWAYS check the returned "similar" list; if it almost matched the right note, call again with that slug.

CORRECTIONS
- Wrong note text → remember with the same slug (new revision).
- Wrong link between notes → connect with supersedesEdgeId.
- No longer true → forget (query mode previews first): edgeIds expire links, nodeIds/slugs retire whole notes out of recall/grep/read. Never delete — history stays queryable via neighborhood includeExpired/asOf.

MENTAL MODEL
- Sources (ingest): raw long material — meeting notes, a design doc. Split into citable spans. Not ranked as beliefs.
- Atoms (remember): short distilled notes — "support owns the help inbox", a how-to. These are what recall finds.
- Edges (connect/forget): links between notes (this decision is for that project).
- Packs (recall): a short brief for one open question — not always the whole note.
- Full notes (read): the complete note.

INVARIANTS
Cite a source or say it's your inference.`;

export const troveTools = [
  // ---- core ----------------------------------------------------------------
  {
    name: "orient",
    tier: "core",
    description:
      "Orient yourself in this Trove workspace in one fast call (zero LLM calls). Returns the live workspace primer markdown plus structured top hubs (with exact slugs and degrees to attach new notes to), active patterns/decisions, common edge predicates, graph health / attention counts, and a day-1 starter hub seed plan when the workspace is empty or has fewer than 3 hubs. Call at session start when your MCP client does not auto-load server instructions or trove://workspace-guide.",
    inputSchema: orientInputSchema,
  },
  {
    name: "remember",
    tier: "core",
    description:
      "Save a short distilled note (a fact, decision, or how-to) — not a raw dump. Same title/slug revises; otherwise creates. Prefer several small linked notes while you work (e.g. 'refunds within 14 days', 'CS owns churn email') over one 'notes from today' blob. Pass optional `kind` (e.g. a workspace-registered kind like 'adr' or 'runbook') to align base type, persist `metadata.kind`, and route to its default hub; pass optional `idempotencyKey` for safe retries without creating duplicates. Always check returned `similar` (scored by title or, in a team, meaning; in a team each says which space it is in) and re-call with slug if the right note almost matched. Cite evidence as { quote: \"the span's own words, copied from what you were served\" } — Trove resolves it to the right text unit (exact first, then fuzzy) and stores a W3C TextQuoteSelector, so you never echo a UUID. Raw textUnitIds from an ingest/recall/grep/read response still work, but only ids you were actually served this session; resolvable UUID citations always attach, while note-level weak support returns `evidenceUnsupported`. Check `complete`: false means requested attachments were partial or a write guardrail fired; repair details are in `evidenceRejected`, `evidenceUnserved`, `evidenceUnsupported`, `evidenceStale` (an older citation still states the value you just replaced: cite the new span), `linkRejected`, `orphanWarning` (with `suggestedHubs`), `duplicateWarning`, `oversizedAtom`, `uncitedClaim`, or `quality`. No source at all? Pass `inferred: true` to explicitly mark agent inference (and note it in the summary) instead of triggering an uncited-claim warning. Link each note to a project or topic hub (see `orient` or `suggestedHubs`).",
    inputSchema: rememberInputSchema,
  },
  {
    name: "recall",
    tier: "core",
    description:
      "Open questions only — e.g. 'how do we handle refunds?' — returns a short ranked brief with citations plus an immutable `receiptId` and `replayUrl` when receipts are enabled (pass `receiptId` to `report_outcome` afterward to improve future ranking). Not for exact ids or error strings (use grep) or when you already know the note name (use read). Default tokenBudget 8000 covers the whole response. Read context: it holds every packed body once. Atoms name the notes (id, slug, title) with score, hops (true graph distance from the match) and contentTruncated (body was cut; read the slug for all of it); pass bodies: true to also get bodies inside atoms. Evidence is relevance-ranked to the query. weakMatch true means probably no note here answers the question: if none plainly does, say so instead of answering from the leads. An atom marked SUPERSEDED has been replaced by a newer note (named in the header) — prefer the successor, cite the superseded one only for history. The brief is a digest; if the right note is on top but incomplete, follow with read on that slug. Always answers from present belief — there is no asOf here; for what a fact said or which links were believed at a past time use read or neighborhood with asOf. Time words in the question are read from the query itself — ask 'what did the deploy process look like in January' or 'which database do we use currently' and the ranking prefers facts that were true then; when a window is understood the pack reports it as temporalScope, so say 'as of January' when you answer.",
    inputSchema: recallInputSchema,
  },
  {
    name: "report_outcome",
    tier: "core",
    description:
      "Report which recalled atoms helped or misled your task using a `receiptId` returned by `recall`. Only atom IDs or slugs present in that receipt are accepted (anti-gaming). Updates utility counts so helpful memories rank higher and misleading memories rank lower on future recalls.",
    inputSchema: reportOutcomeInputSchema,
  },
  {
    name: "grep",
    tier: "core",
    description:
      "Prefer this over recall for an exact string: ticket id, product code, error text, config key, email, URL path (e.g. INV-1042, ECONNRESET, FEATURE_DARK_MODE). Searches note text and raw sources; invalid regex falls back to literal. Returns excerpts + ids — then read if you need the full note.",
    inputSchema: grepInputSchema,
  },
  {
    name: "read",
    tier: "core",
    description:
      "Open one note or raw source by id or name (slug) — full body, not a short brief. For nodes, pass asOf to recover the title, summary, and content recorded at that time. Evidence and annotations remain current. Use when you know the name or after grep/recall found it. A retired note's slug opens the note that superseded it, marked redirectedFrom.",
    inputSchema: readAnyInputSchema,
  },
  {
    name: "connect",
    tier: "core",
    description:
      "Link two notes (this decision is for that project, this how-to is part of onboarding). Every new note should hang off a hub. Pass supersedesEdgeId to replace an old link without deleting history.",
    inputSchema: linkInputSchema,
  },
  {
    name: "forget",
    tier: "core",
    description:
      "Retire a belief that is no longer true. Pass nodeIds/slugs to tombstone whole notes (they leave recall, grep, and read), edgeIds to expire links, or a query to preview first (dryRun defaults true in query mode). Nothing is hard-deleted — supersession history stays queryable via neighborhood includeExpired/asOf. restore: true with nodeIds brings retired notes back with their links.",
    inputSchema: forgetInputSchema,
  },
  {
    name: "shareable",
    tier: "curator",
    description:
      "List your private notes (newest first, paged by limit/offset; total says how many) so you can propose which ones belong in the team space. " + SPACE_RULES + " Anything marked looksLikeCredential stays private. Notes the person already declined are not listed. closestTeamNote names a team note that may state the same fact. The person decides: show them the proposed list and share only what they approve.",
    inputSchema: shareableInputSchema,
  },
  {
    name: "share",
    tier: "curator",
    description:
      "Move your private notes (nodeIds or slugs) into the team space, where every teammate's agents can recall and read them. Only after the person approved the list. Notes that look like they contain a credential, whose slug the team already has, or that break a strict team policy, are skipped with a reason. Under a strict policy, facts that cite no source need inferred: true. The passages a note cites go with it so teammates can check them; its links stay private. Pass keepPrivate: true for notes the person declined, so shareable stops proposing them.",
    inputSchema: shareInputSchema,
  },
  {
    name: "unshare",
    tier: "curator",
    description:
      "Take shared notes (nodeIds or slugs) out of the team space and back to the private space they were shared from. Only the person who shared a note or a team admin can; notes written straight to the team are skipped.",
    inputSchema: shareInputSchema,
  },
  // ---- curator ---------------------------------------------------------------
  {
    name: "configure_policy",
    tier: "curator",
    description:
      "Inspect or update this workspace's Living Workspace Policy (`enforcement`: 'nudge' | 'strict', custom `kinds`, allowed `predicates`, `predicateAliases`, pinned `anchors`, `rules`, `retention`, background-extraction `strategies`) and approve or dismiss pending policy proposals. Call with no arguments to inspect the active policy and pending proposals. Any member can inspect the team policy (`space: \"team\"`); only a team admin can change it.",
    inputSchema: configurePolicyInputSchema,
  },
  {
    name: "ingest",
    tier: "curator",
    description:
      "Store long raw material (meeting notes, a doc, a paste) as evidence spans. Pass optional `idempotencyKey` for safe retries without duplicating the source. Does not create a findable belief by itself — next: remember 3–7 short facts citing those spans, then connect them to a topic. Pipeline: ingest → remember → connect.",
    inputSchema: ingestInputSchema,
  },
  {
    name: "annotate",
    tier: "curator",
    description:
      "Tag a source span (supports / contradicts / important quote / …) without creating a new note. Use for provenance marks only.",
    inputSchema: annotateInputSchema,
  },
  {
    name: "neighborhood",
    tier: "curator",
    description: "Return a bounded graph neighborhood around a node — each node carries its BFS level from the seed. Bound with maxNodes, filter valid-time with validAt, or pass asOf/includeExpired for recorded-time history.",
    inputSchema: neighborhoodInputSchema,
  },
  {
    name: "project",
    tier: "curator",
    description: "Render a node as markdown, a mind map, or an agent context pack.",
    inputSchema: projectInputSchema,
  },
  {
    name: "views",
    tier: "curator",
    description: "List saved mind-map and projection views.",
    inputSchema: listViewsInputSchema,
  },
  {
    name: "read_view",
    tier: "curator",
    description: "Read a saved mind-map view with included nodes and edges.",
    inputSchema: readViewInputSchema,
  },
  {
    name: "create_view",
    tier: "curator",
    description: "Create a durable saved mind-map view from a root node, search query, or explicit node set.",
    inputSchema: createViewInputSchema,
  },
  {
    name: "delete_view",
    tier: "curator",
    description: "Delete a saved mind-map view by id or slug.",
    inputSchema: deleteViewInputSchema,
  },
  // ---- operator ----------------------------------------------------------------
  {
    name: "events",
    tier: "operator",
    description: "Read cursor-paginated graph mutation events for interface sync.",
    inputSchema: eventFeedInputSchema,
  },
  {
    name: "lint",
    tier: "operator",
    description: "Find graph health issues such as orphan nodes, missing evidence, duplicate titles, and dangling edges.",
  },
  {
    name: "jobs",
    tier: "operator",
    description: "List durable maintenance jobs for projections, lint, and embedding refresh. Scoped to your own jobs; operators without an owner see every job.",
    inputSchema: listJobsInputSchema,
  },
  {
    name: "enqueue_job",
    tier: "operator",
    description: "Enqueue a durable maintenance job. Admin scope required.",
    inputSchema: enqueueJobInputSchema,
  },
  {
    name: "run_job",
    tier: "operator",
    description: "Claim and run one pending durable maintenance job inline. Admin scope required.",
    inputSchema: runJobInputSchema,
  },
  {
    name: "export_obsidian",
    tier: "operator",
    description: "Export an Obsidian projection with markdown pages, canvas, log, and manifest.",
  },
] as const;

export function visibleTiers(scopes: TroveScope[] | undefined): Set<ToolTier> {
  // No auth context (local stdio, auth disabled) sees everything.
  if (!scopes) return new Set(["core", "curator", "operator"]);
  if (scopes.includes("graph:admin")) return new Set(["core", "curator", "operator"]);
  if (scopes.some((scope) => scope.startsWith("graph:write"))) return new Set(["core", "curator"]);
  return new Set(["core"]);
}

/** Look up the shared tool description used by both HTTP /v1/tools and MCP registerTool. */
export function toolDescription(name: string): string {
  const tool = troveTools.find((entry) => entry.name === name);
  if (!tool) throw new Error(`Unknown trove tool: ${name}`);
  return tool.description;
}
