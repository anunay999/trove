// The fictional policy in the runnable API example.
function terms(title: string, days: number, appliesTo: string) {
  return { title, days, quote: `${appliesTo} have a ${days}-day refund window.` };
}

export const POLICY = [
  terms("Original terms", 30, "Annual plans renewed before December 1"),
  terms("Updated terms", 14, "Annual plans renewed on or after December 1"),
] as const;
