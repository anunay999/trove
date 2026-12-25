// The same fictional policy appears on the homepage and in the runnable API example.
function terms(title: string, days: number, appliesTo: string) {
  return { title, days, quote: `${appliesTo} have a ${days}-day refund window.` };
}

export const POLICY = [
  terms("Original terms", 30, "Annual plans renewed before December 1"),
  terms("Updated terms", 14, "Annual plans renewed on or after December 1"),
] as const;

export const AGENTS = ["Support bot", "Billing copilot", "Sales assistant"] as const;

// The homepage demo corrects one note. Its API test runs the same edit.
export const RULE = {
  question: "I renewed on Dec 1. What's my refund window?",
  before: "Annual plans have a 30-day refund window.",
  after: "Annual plans renewed on or after December 1 have a 14-day refund window. Earlier renewals keep 30 days.",
} as const;
