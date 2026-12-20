// Shared between the public pages and the build-time search metadata.
export const SITE = {
  url: "https://mytrove.in/",
  name: "Trove",
  tagline: ["Your AI agents learn.", "Your company keeps the intelligence."],
  title: "Trove - Shared memory your company owns",
  description: "Trove is open-source shared memory for every AI agent you run. Correct a rule once, and they all get the new version on their next lookup.",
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
  "Trove is an open-source memory API and MCP server. Your agents share one set of company knowledge, your team corrects it in one place, and earlier versions stay on record.";

export const LOOP_HEADING = "Trove does the upkeep. Your team makes the calls.";

export const LOOP = [
  {
    when: "A rule changes",
    trove: "Saves the new version and keeps the old one on record.",
    team: "Edit it once. Every agent gets it on the next lookup.",
  },
  {
    when: "An answer goes wrong",
    trove: "Shows which notes the agent retrieved. Notes reported as misleading rank lower.",
    team: "Fix the note, or find out the agent never looked it up.",
  },
  {
    when: "Two notes disagree",
    trove: "Marks a clearly outdated note as replaced and flags the rest for review.",
    team: "Decide which one is right, or undo the change.",
  },
  {
    when: "You switch models",
    trove: "Keeps your notes, sources and history in your workspace.",
    team: "Connect the new agent, export your notes, or run Trove yourself.",
  },
] as const;

export const FAQ = [
  {
    q: "How do my agents learn?",
    a: "Two things. Your team corrects a note, and agents get the new version. Agents also report which notes helped or misled them, and that changes how those notes rank. Trove does not train or fine-tune a model.",
  },
  {
    q: "How does a correction reach every agent?",
    a: "Your agents query the same workspace over HTTP or MCP, so the next lookup returns the new version. Open conversations keep the old rule until they look it up again. Trove supplies the rule, and your app's model writes the answer.",
  },
  {
    q: "Can I see why an agent got something wrong?",
    a: "Each API or MCP lookup saves a receipt of the notes Trove returned and their versions, so you can tell whether the agent had an outdated rule. Your app's logs show what reached the model and what it said.",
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
