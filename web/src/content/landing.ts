// Shared between the public pages and the build-time search metadata.
export const SITE = {
  url: "https://mytrove.in/",
  name: "Trove",
  tagline: ["Your AI agents learn.", "Your company keeps the intelligence."],
  title: "Trove: the open-source company brain for AI agents",
  lead: "Trove is an open-source company brain for AI agents. Correct it once and every agent gets the new answer.",
  description: "Trove is an open-source company brain. Claude Code, Codex, Cursor and your own AI agents share one memory you can correct, trace and keep.",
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
  "Trove is an open-source company brain: one shared memory that Claude Code, Codex, Cursor and your own apps read and write over MCP or HTTP. Your team corrects it in one place, each lookup keeps a receipt, and earlier versions stay on record.";

export const LOOP_HEADING = "Trove does the upkeep. Your team makes the calls.";

export const LOOP = [
  {
    when: "A rule changes",
    trove: "Saves the new version and keeps the old one.",
    team: "Edit it once. Every agent gets it on the next lookup.",
  },
  {
    when: "An answer goes wrong",
    trove: "Shows which notes the agent was given.",
    team: "Fix the note, or find out the agent never looked.",
  },
  {
    when: "Two notes disagree",
    trove: "Replaces a clearly outdated note and flags the rest.",
    team: "Pick the right one, or undo the change.",
  },
  {
    when: "You switch models",
    trove: "Keeps your notes, sources and history.",
    team: "Connect the new agent and carry on.",
  },
] as const;

export const FAQ = [
  {
    q: "What is a company brain for AI agents?",
    a: "A company brain is a shared memory of what your company knows, such as policies, decisions and past fixes, that people and AI agents can look up. Trove stores it as short notes that can quote their source, so you can check an answer and correct it.",
  },
  {
    q: "How do I share memory between Claude Code, Codex and Cursor?",
    a: "Connect each tool to the same Trove account over MCP. A note saved in one is available to the others on their next lookup. A chat that is already open keeps the old version until it looks again.",
  },
  {
    q: "How is Trove different from RAG or a vector database?",
    a: "Those search your documents. Trove also keeps the facts you settled on, so you can correct one fact, see which version an agent was given and read what it said before. It runs on PostgreSQL and works with keyword search, semantic search or both.",
  },
  {
    q: "Do agents learn on their own?",
    a: "They can save notes as they work and report which notes helped or misled them, which changes how those notes rank. Your team can correct any note. Trove does not train or fine-tune a model.",
  },
  {
    q: "Can I see why an agent got something wrong?",
    a: "Each API or MCP lookup saves a receipt of the notes Trove returned and their versions, so you can tell whether the agent had an outdated rule. Your app's logs show what reached the model and what it said.",
  },
  {
    q: "Can my whole team use it?",
    a: "Yes. Each person keeps private notes next to a shared team space. You can create teams yourself when you self-host. On hosted Trove, ask us through the Enterprise form.",
  },
  {
    q: "What happens if I run out of lookups?",
    a: "New lookups and graph chats pause until the monthly reset at midnight UTC on the first of the month, or until you upgrade. You can still read notes, search by text, open existing receipts and export your data.",
  },
  {
    q: "Can I self-host Trove and take my data with me?",
    a: "Yes. Trove is MIT licensed and runs on your own PostgreSQL database. You can also export your notes as Markdown, with the links between them, to an Obsidian vault.",
  },
] as const;
