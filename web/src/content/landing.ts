/**
 * The landing's answer-shaped copy, kept in one place.
 *
 * The page renders it, and vite.config.ts reads the same objects to write the
 * FAQPage structured data and the no-JavaScript fallback into index.html, so a
 * crawler or an answer engine that never runs the bundle reads exactly what a
 * visitor reads. Edit here, not in index.html.
 */

export const SITE = {
  url: "https://mytrove.in/",
  name: "Trove",
  title: "Trove: long-term memory for AI agents | Open-source MCP memory server",
  description:
    "Trove is an open-source MCP memory server that gives Claude Code, Codex, Cursor and any MCP agent one shared long-term memory. Every fact cites its source, and old beliefs are superseded, never overwritten.",
  tagline: "Your agents forget. Trove remembers, with receipts.",
  github: "https://github.com/anunay999/trove",
  docs: "https://github.com/anunay999/trove/blob/main/docs/quickstart.md",
  connect: 'claude mcp add trove --transport http https://mytrove.in/mcp --header "Authorization: Bearer <your trove_ key>"',
} as const;

/** The one-paragraph definition answer engines quote. Lead with the noun. */
export const DEFINITION =
  "Trove is an open-source MCP memory server. It gives every AI agent you use (Claude Code, Codex, Cursor, claude.ai or any other MCP client) one shared, long-term memory graph. Agents save what they learn with remember and ingest, and load it back with recall, grep and read. Every saved fact cites the source text that justifies it, or is plainly marked as agent inference, and when a fact changes the old belief is superseded instead of deleted, so you can always ask what was true on a given date.";

export const PILLARS = [
  {
    term: "Receipts on every fact",
    body: "A memory points at the exact span of the transcript, doc or file it came from. No source? It is labelled agent inference, and the linter flags it for review.",
  },
  {
    term: "Superseded, never overwritten",
    body: "When a belief changes, the old one is retired with a date, not erased. Ask what the graph believed last Tuesday and get last Tuesday's answer.",
  },
  {
    term: "One memory for every agent",
    body: "Teach Claude Code a rule in the morning and Cursor already knows it after lunch. One graph, every MCP client, your key.",
  },
  {
    term: "Recall that fits the budget",
    body: "recall packs the most relevant memories into the token budget you set, ranked by relevance, recency and how often they have been used.",
  },
] as const;

export const STEPS = [
  {
    verb: "ingest",
    title: "Keep the raw source",
    body: "Meeting notes, a design doc, a pasted thread. Trove splits it into addressable spans you can cite.",
  },
  {
    verb: "remember",
    title: "Distill what is true",
    body: "The agent writes short facts and decisions, each citing the span behind it, and links them to projects and people.",
  },
  {
    verb: "recall",
    title: "Load it next session",
    body: "Any agent asks a plain question and gets a tight, sourced brief instead of re-deriving what you already know.",
  },
] as const;

export const VERBS = [
  { verb: "remember", body: "Save or revise one fact, decision or how-to." },
  { verb: "recall", body: "A token-budgeted brief for an open question." },
  { verb: "grep", body: "Exact or regex search for ids, ports, error text." },
  { verb: "read", body: "The full note, now or as of any date." },
  { verb: "connect", body: "Link two notes, or supersede an old link." },
  { verb: "forget", body: "Retire a belief. History stays queryable." },
  { verb: "ingest", body: "Store raw material as citable spans." },
] as const;

export const COMPARISON = {
  columns: ["Trove", "A notes file per agent"],
  rows: [
    { label: "Shared across Claude, Codex, Cursor", trove: "Yes, one graph over MCP", other: "One file per tool" },
    { label: "Shows where a fact came from", trove: "Cited source span", other: "Rarely" },
    { label: "Keeps history when a fact changes", trove: "Superseded with a date", other: "Overwritten" },
    { label: "Loads only what is relevant", trove: "recall within a token budget", other: "Whole file, every session" },
    { label: "Browsable by a human", trove: "Dashboard and graph explorer", other: "A long markdown file" },
  ],
} as const;

export const FAQ = [
  {
    q: "What is Trove?",
    a: "Trove is an open-source MCP memory server that gives AI agents a shared, long-term memory. Claude Code, Codex, Cursor and any other MCP client read and write the same knowledge graph, and every fact in it cites its source.",
  },
  {
    q: "How do I give Claude Code long-term memory?",
    a: "Create an API key at mytrove.in, then run claude mcp add trove --transport http https://mytrove.in/mcp with your key as a Bearer header. Claude Code gets the remember, recall, grep and read tools and uses them across sessions.",
  },
  {
    q: "Does Trove work with Cursor, Codex and claude.ai?",
    a: "Yes. Trove speaks the Model Context Protocol, so any MCP-capable client can connect. claude.ai and Claude Desktop connect through the Connectors panel with OAuth sign-in; Codex, Cursor and others use the same endpoint with an API key.",
  },
  {
    q: "How is Trove different from a vector database or a CLAUDE.md file?",
    a: "A notes file is per tool and gets overwritten; a vector store returns similar chunks with no notion of truth over time. Trove stores distilled facts that cite their source, links them in a graph, keeps superseded beliefs with dates, and packs recall into a token budget.",
  },
  {
    q: "What happens when a fact changes?",
    a: "The new belief supersedes the old one. The old belief is retired with a date, not deleted, so recall answers from what is true now while read and neighborhood can still show what the graph believed at any earlier point.",
  },
  {
    q: "Is Trove free and open source?",
    a: "Trove is open source under the AGPL-3.0 licence. You can self-host it with Docker and Postgres, or use the hosted service at mytrove.in.",
  },
  {
    q: "Can my team share one memory?",
    a: "Yes. Teams get a shared space next to each person's private one. Agents choose where a memory belongs, private notes stay private, and a note can be shared or taken back later.",
  },
] as const;
