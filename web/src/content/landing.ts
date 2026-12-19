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
  title: "Trove — Living memory for every AI tool you use",
  description:
    "Trove gives Claude, ChatGPT, Cursor, Codex, and every AI tool you use one shared, reliable memory. Every fact links back to its source, and old decisions update cleanly without erasing history.",
  tagline: "Living memory for every agent you run.",
  github: "https://github.com/anunay999/trove",
  contact: "a@mytrove.in",
  docs: "https://github.com/anunay999/trove/blob/main/docs/quickstart.md",
  connect: "claude mcp add --transport http trove https://mytrove.in/mcp",
} as const;

/** The one-paragraph definition answer engines quote. Lead with the noun. */
export const DEFINITION =
  "Trove is an open-source shared memory layer for your AI tools. Whether you use Claude, ChatGPT, Cursor, Codex, or any custom MCP client, Trove keeps your notes, decisions, and context in one living memory workspace. Every saved fact points directly to its original source or is clearly marked as an AI guess, updated decisions replace old ones cleanly while preserving history, and automatic checkups catch stale notes and conflicts before they cause mistakes.";

export const PILLARS = [
  {
    term: "One memory across every AI you use",
    body: "Decide something in Claude today and pick right back up in ChatGPT, Cursor, or Codex tomorrow — no copy-pasting or re-explaining.",
  },
  {
    term: "Every answer points back to its source",
    body: "See the exact note, doc, or meeting line behind every memory — and immediately spot when an AI is guessing.",
  },
  {
    term: "Old decisions update instead of piling up",
    body: "When plans change, today’s answer stays front and center while past versions stay intact whenever you want to look back.",
  },
  {
    term: "Clean summaries & daily checkups",
    body: "Every project stays rolled up into a crisp, cited topic brief, while automatic checkups flag fading notes and conflicting decisions.",
  },
] as const;

export const STEPS = [
  {
    verb: "ingest",
    title: "Bring in your notes & docs",
    body: "Meeting notes, project plans, research, or an Obsidian vault. Trove keeps the original text ready to quote and link back to.",
  },
  {
    verb: "remember",
    title: "Save what matters",
    body: "As you work, your AI tools save key facts and decisions linked to their source, connecting related topics and updating outdated notes cleanly.",
  },
  {
    verb: "recall",
    title: "Pick up right where you left off",
    body: "Next session, any connected AI gets a short, relevant, cited summary — no endless chat history or repeated explanations.",
  },
] as const;

export const COMPARISON = {
  columns: ["Trove", "Supermemory", "Mem0"],
  rows: [
    {
      label: "Source links & guess detection",
      trove: "Links every fact to the exact quote behind it; marks unverified AI guesses clearly",
      supermemory: "Document-level links; no clear split between verified facts and AI guesses",
      mem0: "Short extracted snippets per chat; no exact source quotes",
    },
    {
      label: "Clean history when plans change",
      trove: "Updates current answers while preserving past versions — look back at any earlier date",
      supermemory: "Merges updates into profiles; no built-in way to view what was true on a past date",
      mem0: "Appends new facts with a basic log; no point-in-time history views",
    },
    {
      label: "Visual memory you can explore",
      trove: "Interactive memory map plus cited Q&A chat that shows what was looked up",
      supermemory: "List and document view; no live visual memory explorer",
      mem0: "Graph view gated to paid cloud; no live lookup explorer",
    },
    {
      label: "Keeps itself fresh & organized",
      trove: "Tracks active vs. fading notes, flags conflicts in a daily digest, and builds live topic summaries",
      supermemory: "Static profiles and saved chunks; no staleness checks or conflict digests",
      mem0: "Basic recency sorting and manual expiry; no automatic conflict detection",
    },
    {
      label: "Focused, relevant context",
      trove: "Combines keywords, meaning, and linked topics into a concise, cited brief — no chat bloat",
      supermemory: "Returns raw matching chunks without summarizing connected context",
      mem0: "Returns flat fact lists without connected topic briefs",
    },
    {
      label: "Open-source & yours to keep",
      trove: "100% open-source (MIT) with self-hosting and 1-click Markdown export for Obsidian",
      supermemory: "Closed-source backend; full self-hosting gated to enterprise plans",
      mem0: "Open-source core, with graph features kept in managed cloud; no Obsidian export",
    },
  ],
} as const;

export const FAQ = [
  {
    q: "What is Trove?",
    a: "Trove is an open-source shared memory layer for all your AI tools. Claude, ChatGPT, Cursor, Codex, and custom MCP clients can read and update the same memory, with every fact linked back to its source.",
  },
  {
    q: "How do I connect Claude, Cursor, Codex, or other tools?",
    a: "Sign in free at mytrove.in, or run claude mcp add --transport http trove https://mytrove.in/mcp. Claude connects directly with one click, while Cursor, Codex, and custom tools connect using an API key from your dashboard.",
  },
  {
    q: "How is Trove different from static note files or built-in AI memory?",
    a: "Static note files get stale quickly and have to be loaded in full every session. Built-in tool memories lock your context inside one app without clear sources or history. Trove works across every AI tool you use, pulls in only what is relevant, links every fact to its source, and keeps old decisions neatly archived.",
  },
  {
    q: "What happens when a decision or fact changes?",
    a: "Trove updates the current answer and archives the previous version with a date instead of deleting it. Everyday lookups return what is true today, and you can still check what the decision was on any earlier date.",
  },
  {
    q: "What is included in Free vs Pro vs Self-host?",
    a: "Self-hosting is free forever under the MIT License with unlimited notes, imports, lookups, and memory chat on your own database. Hosted Free ($0, no card required) includes 250 notes, 5 MB of imported text, 1,000 monthly lookups, and 30 AI memory-chat answers. Hosted Pro ($15/month or $144/year) expands limits to 5,000 notes, 250 MB of imported text, 25,000 monthly lookups, and 1,000 memory-chat answers, plus live topic briefs, daily digests, and priority support.",
  },
  {
    q: "Can I export my memory or self-host later?",
    a: "Yes. You can export your entire memory as clean Markdown files for Obsidian or any note app in one click, or run Trove yourself on standard Postgres. There is zero lock-in.",
  },
  {
    q: "Can a team share one memory workspace?",
    a: "Yes. Teams get a shared workspace alongside each person's private memory space. Private notes stay private, and anything worth sharing can be moved to or removed from team memory anytime.",
  },
] as const;
