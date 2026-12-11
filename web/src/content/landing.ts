/**
 * The landing's answer-shaped copy, kept in one place.
 *
 * The page renders it, and web/seo.ts reads the same objects to write the
 * FAQPage structured data and the no-JavaScript fallback into index.html, so a
 * crawler or an answer engine that never runs the bundle reads exactly what a
 * visitor reads. Edit here, not in index.html.
 */

export const SITE = {
  url: "https://mytrove.in/",
  name: "Trove",
  title: "Trove — Living memory for every agent you run | Open-source MCP memory graph",
  description:
    "Trove is an open-source MCP memory server that gives Claude Code, Codex, Cursor and any MCP agent one shared, cited, bitemporal memory graph. Every fact cites its source, and superseded beliefs stay queryable.",
  tagline: "Living memory for every agent you run.",
  github: "https://github.com/anunay999/trove",
  docs: "https://github.com/anunay999/trove/blob/main/docs/quickstart.md",
  connect: "claude mcp add --transport http trove https://mytrove.in/mcp",
} as const;

/** The one-paragraph definition answer engines quote. Lead with the noun. */
export const DEFINITION =
  "Trove is an open-source MCP memory server. It gives every AI agent you run (Claude Code, Codex, Cursor, claude.ai, or any custom MCP client) one shared, cited, bitemporal memory graph. Agents write facts with remember and ingest, and recall token-budgeted briefs with recall, grep, and read. Every fact carries exact span provenance or is explicitly tagged as inference, superseded beliefs stay queryable via asOf, and background vitality checks surface contradictions and drift automatically.";

export const PILLARS = [
  {
    term: "Shared MCP memory",
    body: "Claude Code writes a decision and Cursor or Codex recalls it immediately over Streamable HTTP MCP.",
  },
  {
    term: "Source citations & receipts",
    body: "Every fact carries exact span provenance from the transcript, doc, or file behind it, or is visibly tagged as agent inference.",
  },
  {
    term: "Bitemporal time travel",
    body: "Beliefs are superseded with a timestamp, never overwritten. Query what your graph believed as of any date.",
  },
  {
    term: "Living vitality & topic briefs",
    body: "Notes track vitality automatically (thriving, steady, fading, contested), surface drift in morning briefings, and compile into cited topic briefs served in under 20ms.",
  },
] as const;

export const STEPS = [
  {
    verb: "ingest",
    title: "Keep the raw source",
    body: "Meeting notes, a design doc, a postmortem, or an Obsidian vault. Trove splits it into addressable spans you can cite.",
  },
  {
    verb: "remember",
    title: "Distill what is true",
    body: "Agents write concise facts and decisions citing the source span behind them, linking hubs across projects and superseding outdated beliefs cleanly.",
  },
  {
    verb: "recall",
    title: "Load it next session",
    body: "Any connected agent asks a plain question and receives a token-budgeted, cited brief ranked by hybrid search, 1-hop graph expansion, and ACT-R activation.",
  },
] as const;

export const COMPARISON = {
  columns: ["Trove", "Supermemory", "Mem0"],
  rows: [
    {
      label: "Source receipts & inference hygiene",
      trove: "Exact span-level receipts; unsourced claims are tagged agent_inference and flagged by the linter",
      supermemory: "Document/chunk links; no strict cited-vs-inference contract",
      mem0: "LLM-extracted fact strings tied to session/run IDs; no span-level source receipts",
    },
    {
      label: "Bitemporal time travel (asOf)",
      trove: "Full validity intervals; superseded beliefs stay queryable as of any past date",
      supermemory: "Internal profile merging & versioning; no native asOf point-in-time graph queries",
      mem0: "Additive extraction with a local audit log; no bitemporal validity-interval queries",
    },
    {
      label: "Human-inspectable memory graph",
      trove: "Interactive Rings, 2D & 3D explorer plus cited Graph Chat with live retrieval traces",
      supermemory: "Memory list & document canvas; no live retrieval-trace graph explorer",
      mem0: "Native knowledge graph gated to managed cloud; no live retrieval-trace explorer",
    },
    {
      label: "Living vitality & morning briefings",
      trove: "ACT-R vitality (thriving, steady, fading, contested), $0-idle drift briefings & <20ms topic briefs",
      supermemory: "Static user profiles + RAG chunks; no vitality decay or morning drift briefings",
      mem0: "Recency ranking & manual expiry; no automated contradiction or vitality briefings",
    },
    {
      label: "Token-budgeted hybrid recall",
      trove: "Hybrid lexical + pgvector halfvec + 1-hop graph expansion + ACT-R packed to your token budget",
      supermemory: "Vector + document RAG chunks without graph-hop token budget packing",
      mem0: "Top-K extracted facts without token-budgeted 1-hop graph packing",
    },
    {
      label: "Open-source & zero lock-in",
      trove: "100% AGPL-3.0 on standard Postgres + pgvector, plus 1-click Obsidian Markdown export",
      supermemory: "Closed-source production backend; full self-hosting tier-gated",
      mem0: "Apache-2.0 core, with graph features split into managed cloud; no Obsidian export",
    },
  ],
} as const;

export const FAQ = [
  {
    q: "What is Trove?",
    a: "Trove is an open-source MCP memory server that gives every AI agent you run one shared, cited, bitemporal knowledge graph. Claude Code, Codex, Cursor, claude.ai, and custom MCP agents read and write the same memory, and every fact cites its source span.",
  },
  {
    q: "How do I connect Claude Code, Codex, or Cursor?",
    a: "Sign in free at mytrove.in, or run claude mcp add --transport http trove https://mytrove.in/mcp. Claude Code and claude.ai can authenticate directly over OAuth, while Codex, Cursor, and custom scripts can connect using an API key from your dashboard.",
  },
  {
    q: "How is Trove different from CLAUDE.md or built-in tool memory?",
    a: "CLAUDE.md files are static, overwritten in place, and loaded whole every session. Built-in tool memories trap context inside one vendor without citations or history. Trove is shared across every MCP client, packs only relevant memories into your token budget, links every fact to its source span, and preserves superseded beliefs with dates.",
  },
  {
    q: "What happens when a decision or fact changes?",
    a: "Trove supersedes the old belief with a timestamp instead of deleting it. Default recall returns what is true today, while read and graph queries with asOf let you inspect exactly what your agents believed on any earlier date.",
  },
  {
    q: "What is included in Free vs Pro vs Self-host?",
    a: "Self-hosting is free forever under AGPL-3.0 with unlimited notes, imports, recalls, and graph chat on your own Postgres. Hosted Free ($0, no card required) includes 250 notes, 5 MB imported text, 1,000 monthly recalls, and 30 AI graph-chat answers. Hosted Pro ($15/month or $144/year) expands limits to 5,000 notes, 250 MB imported text, 25,000 monthly recalls, 1,000 graph-chat answers, plus living topic briefs, morning briefings, and priority support.",
  },
  {
    q: "Can I export my memory or move to self-hosting later?",
    a: "Yes. Your graph lives in standard Postgres with pgvector, and you can export your entire memory graph as clean Markdown notes for Obsidian or any local tool in one click. There is zero lock-in.",
  },
  {
    q: "Can a team share one memory graph?",
    a: "Yes. Teams get a shared workspace alongside each member's private memory space. Agents choose where a memory belongs, private notes stay private, and notes can be promoted to or retracted from team scope anytime.",
  },
] as const;
