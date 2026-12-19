// The same fictional policy appears on the homepage and in the runnable API example.
function terms(when: string, title: string, days: number) {
  return { when, title, days, quote: `Annual plans have a ${days}-day refund window.` };
}

export const POLICY = [terms("At lookup", "Original terms", 30), terms("Today", "Updated terms", 14)] as const;
