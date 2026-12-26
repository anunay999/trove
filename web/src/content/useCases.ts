// Sample questions for the hero. Each answer comes from a note another agent saved.
// tests/web-use-cases.test.ts runs them, and every claim below, through the API.
export const MOMENTS = [
  {
    who: "Claude Code",
    ask: "What should I build next?",
    word: "SSO",
    from: "Your sales agent heard it on three lost deals.",
    note: "What to build next",
    answer: "Build SSO next. We lost three deals because we don't have it.",
  },
  {
    who: "Sales agent",
    ask: "Can I promise a June launch?",
    word: "JULY",
    from: "Codex moved the launch last night.",
    note: "Launch date",
    answer: "The launch moved from June to July.",
  },
  {
    who: "Support bot",
    ask: "Has checkout broken before?",
    word: "TWICE",
    from: "Your on-call agent saved the fix in February.",
    note: "Checkout incidents",
    answer: "Checkout has broken twice before. Both times the nightly export held every connection.",
  },
] as const;

export const USE_CASES_HEADING = ["One agent learns it.", "The next one knows it."] as const;

export const USE_CASES = {
  onCall: { name: "On-call", pitch: "That 2 a.m. error already has a fix." },
  coding: { name: "Coding", pitch: "Claude Code stops. Codex picks up." },
  support: { name: "Support", pitch: "Every bot, one policy." },
  sales: { name: "Sales", pitch: "Look up what you promised." },
  analytics: { name: "Analytics", pitch: "Three reports. One definition." },
  product: { name: "Your product", pitch: "An app that remembers each customer." },
  audits: { name: "Audits", pitch: "See what an agent was given in March." },
  fix: { name: "Corrections", pitch: "Fix one note. Every agent's next lookup gets it." },
} as const;
