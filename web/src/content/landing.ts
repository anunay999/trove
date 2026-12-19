// Shared between the public pages and the build-time search metadata.
export const SITE = {
  url: "https://mytrove.in/",
  name: "Trove",
  tagline: "Agent memory you can debug.",
  title: "Trove - Agent memory you can debug",
  description: "When an answer looks wrong, use Trove's API to see which facts your app retrieved and what changed since.",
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
  "Trove is an open-source memory API and MCP server. Save facts with their sources, keep a receipt when your app retrieves them, and inspect earlier versions when a fact changes.";

export const STEPS = [
  {
    title: "Save a fact and its source",
    body: "Link the 30-day refund window to the exact line in your terms.",
  },
  {
    title: "Keep the receipt",
    body: "When your app looks up the policy, log the receipt ID with the support request.",
  },
  {
    title: "Check what changed",
    body: "Compare the policy your app retrieved with the 14-day rule on file today.",
  },
] as const;

export const FAQ = [
  {
    q: "Can I start for free?",
    a: "Yes. Start without a card and upgrade if you need more room.",
  },
  {
    q: "What does a receipt prove?",
    a: "A receipt identifies the notes Trove returned. You can check those notes for edits and replacements. To see what reached the model, check your application's own logs.",
  },
  {
    q: "Can I self-host Trove?",
    a: "Yes. Run the MIT-licensed server on your own Postgres database or export your notes as Markdown.",
  },
] as const;
