// Shared between the public pages and the build-time search metadata.
export const SITE = {
  url: "https://mytrove.in/",
  name: "Trove",
  tagline: ["Your AI agents learn.", "Your company keeps the intelligence."],
  title: "Trove: the company brain for AI agents",
  lead: "Trove is the company brain for AI agents. What one learns, the next one can use.",
  description: "Trove is a company brain for AI agents. What one agent learns, Claude Code, Codex, Cursor and your own apps can look up, correct and trace.",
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
  "Trove is a company brain: one shared memory that Claude Code, Codex, Cursor and your own apps read and write. Your team can correct it in one place, and earlier versions stay on record.";

export const FAQ = [
  { q: "What is Trove?", a: DEFINITION },
  {
    q: "How do agents share what they learn?",
    a: "Connect each one to the same Trove account over MCP or HTTP. When one saves a note, the others can find it on their next lookup. Trove supplies the notes, and your model writes the answer.",
  },
  {
    q: "How is Trove different from RAG or a vector database?",
    a: "Those search your documents. Trove also keeps the facts you settled on, so you can correct one fact, see which version an agent was given and read what it said before.",
  },
  {
    q: "Can I see why an agent got something wrong?",
    a: "Each lookup saves a receipt of the notes and versions Trove returned, so you can tell if a rule was out of date. It can't tell you what the model used to write its answer.",
  },
  {
    q: "Can my whole team use it?",
    a: "Yes. Each person keeps private notes next to a shared team space. On hosted Trove, ask us through the Enterprise form. You can create teams yourself when you self-host.",
  },
  {
    q: "Can I leave with my data?",
    a: "Yes. Export your notes and their links as Markdown at any time, or run Trove on your own servers.",
  },
] as const;
