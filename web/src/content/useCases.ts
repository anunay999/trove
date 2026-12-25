// Sample questions and notes. tests/web-use-cases.test.ts runs each one through the API.
export const USE_CASES_HEADING = ["Your company already knows the answer.", "Now your agents do too."] as const;

export const USE_CASES = {
  brain: {
    name: "Company brain",
    pitch: "Ask it anything your company has decided.",
    ask: "Who approves a 25% discount?",
    answer: "Finance approves any discount over 20%. Sales leads approve the rest.",
    note: "Discount policy",
  },
  coding: {
    name: "Coding agents",
    pitch: "Claude Code stops. Codex picks up.",
    ask: "Why does reporting use plain SQL?",
    answer: "The ORM made reports too slow, so reporting uses plain SQL.",
    note: "Reporting decision",
  },
  onCall: {
    name: "On-call",
    pitch: "That 2 a.m. error already has a fix.",
    ask: "Have we seen POOL_TIMEOUT before?",
    answer: "Yes, POOL_TIMEOUT on February 11. The nightly export held every connection. We moved it to the replica.",
    note: "February 11 incident",
  },
  support: {
    name: "Customer support",
    pitch: "One policy, not three versions of it.",
    ask: "Can a customer pause their plan?",
    answer: "Customers can pause a plan once a year, for up to 60 days.",
    note: "Plan pause policy",
  },
  analytics: {
    name: "Analytics",
    pitch: "Three reports. One number.",
    ask: "What counts as an active customer?",
    answer: "An active customer pays and signed in within the last 30 days.",
    note: "Active customer definition",
  },
  sales: {
    name: "Sales",
    pitch: "Every promise, with the call it came from.",
    ask: "What did we promise Acme?",
    answer: "Acme keeps current pricing through June, with a review every quarter.",
    note: "Acme renewal call",
  },
  audits: {
    name: "Audits",
    pitch: "See what your agent knew that day.",
    ask: "What was the bot told about pauses on March 3?",
    answer: "It was given version 1, which allowed 90 days. Version 2 set the limit to 60 on March 9.",
    note: "Receipt from March 3",
  },
  product: {
    name: "Your product",
    pitch: "An app that remembers each customer.",
    ask: "How does Priya like her report?",
    answer: "Priya wants her report on one page, in euros, every Monday.",
    note: "Priya's report preferences",
  },
} as const;

/** What feeds the company brain in the lead scene. Each one answers its own question. */
export const SOURCES = [
  { source: "Policies", ...USE_CASES.brain },
  {
    source: "Decisions",
    ask: "Why did we stop Monday releases?",
    answer: "Two Monday releases broke billing in May, so we ship on Tuesdays.",
    note: "Release day decision",
  },
  {
    source: "Owners",
    ask: "Who owns the churn emails?",
    answer: "Customer success has owned the churn emails since August.",
    note: "Email ownership",
  },
  { source: "Incidents", ...USE_CASES.onCall },
  { source: "Call notes", ...USE_CASES.sales },
  { source: "Metrics", ...USE_CASES.analytics },
] as const;
