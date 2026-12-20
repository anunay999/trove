// Shared between the public pages and the build-time search metadata.
export const SITE = {
  url: "https://mytrove.in/",
  name: "Trove",
  tagline: "Give your agents facts you can trace.",
  title: "Trove - Give your agents facts you can trace",
  description: "Turn documents and conversations into shared knowledge. See which facts your app retrieved, open their sources and check what changed.",
  github: "https://github.com/anunay999/trove",
  contact: "a@mytrove.in",
  docs: "/docs/",
  api: "/api/",
  connect: "claude mcp add --scope local --transport http trove https://mytrove.in/mcp",
} as const;

export const SETUP_PROMPT =
  "Connect this coding tool to Trove using https://mytrove.in/setup.txt. " +
  "Reuse an existing connection. Help me sign in, then verify with a private test note I can retrieve in a fresh chat. " +
  "Ask before changing global settings or adding a startup reminder. Do not upload code or chats.";

export const DEFINITION =
  "Trove is an open-source API and MCP server for saving, retrieving and tracing the facts your agents use.";

export const STEPS = [
  {
    title: "Bring in your sources",
    body: "Import a document or send conversation history. Link a fact to the exact words that support it.",
  },
  {
    title: "Set the rules",
    body: "Require citations for important claims. Update a policy without losing the previous version.",
  },
  {
    title: "Retrieve the right context",
    body: "Filter by customer or project and fit the results into your app's token budget.",
  },
  {
    title: "Trace a lookup",
    body: "Save the receipt ID with each request. Reopen it to see what changed and flag misleading results.",
  },
] as const;

export const FAQ = [
  {
    q: "What does a lookup receipt prove?",
    a: "A receipt records the notes Trove returned and their available revision IDs. You can check for edits and replacements. Your app's logs show what reached the model and what it said.",
  },
  {
    q: "What happens if I run out of lookups?",
    a: "New lookups and graph chats pause until the monthly reset at midnight UTC on the first of the month, or until you upgrade. You can still read notes, search by text, open existing receipts and export your data.",
  },
  {
    q: "Can I take my data with me?",
    a: "Yes. Export your notes as Markdown in an Obsidian vault, including links between notes. You can also run Trove on your own PostgreSQL database.",
  },
] as const;
