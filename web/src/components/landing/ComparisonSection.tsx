import { Check, Minus } from "lucide-react";
import { COMPARISON } from "@/content/landing";

export function ComparisonSection() {
  return (
    <section id="compare" aria-labelledby="compare-heading" className="border-t border-[var(--border)] bg-[#090c11]">
      <div className="mx-auto w-full max-w-7xl px-6 py-24 md:py-28 2xl:max-w-[88rem]">
        <header className="max-w-2xl">
          <h2
            id="compare-heading"
            className="text-balance text-[clamp(1.85rem,3.6vw,2.75rem)] font-medium leading-[1.06] tracking-[-0.035em]"
          >
            Built for verifiable truth, not black-box snippets.
          </h2>
          <p className="mt-4 text-pretty text-[16.5px] leading-relaxed text-muted-foreground">
            Supermemory and Mem0 store extracted snippets and embeddings. Trove maintains a cited, bitemporal graph you can inspect, time-travel, and export to plain Markdown anytime.
          </p>
        </header>

        <div className="mt-12 overflow-x-auto rounded-[14px] border border-[var(--border)] bg-[#0b0e14]">
          <table className="w-full min-w-[720px] border-collapse text-left text-[14px]">
            <thead>
              <tr className="border-b border-[var(--border)] bg-[#0d1016]">
                <th
                  scope="col"
                  className="w-[22%] px-5 py-4 font-mono text-[11px] font-normal uppercase tracking-[0.12em] text-muted-foreground"
                >
                  Capability
                </th>
                <th
                  scope="col"
                  className="w-[30%] border-l border-[var(--border)] bg-[var(--signal)]/[0.06] px-5 py-4 font-mono text-[11.5px] font-medium uppercase tracking-[0.12em] text-[var(--signal-strong)]"
                >
                  {COMPARISON.columns[0]}
                </th>
                <th
                  scope="col"
                  className="w-[24%] border-l border-[var(--border)] px-5 py-4 font-mono text-[11px] font-normal uppercase tracking-[0.12em] text-muted-foreground"
                >
                  {COMPARISON.columns[1]}
                </th>
                <th
                  scope="col"
                  className="w-[24%] border-l border-[var(--border)] px-5 py-4 font-mono text-[11px] font-normal uppercase tracking-[0.12em] text-muted-foreground"
                >
                  {COMPARISON.columns[2]}
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--border)]">
              {COMPARISON.rows.map((row) => (
                <tr key={row.label} className="transition-colors hover:bg-white/[0.015]">
                  <th scope="row" className="px-5 py-4 align-top font-medium text-foreground">
                    {row.label}
                  </th>
                  <td className="border-l border-[var(--border)] bg-[var(--signal)]/[0.04] px-5 py-4 align-top text-foreground">
                    <span className="flex items-start gap-2.5">
                      <Check className="mt-0.5 size-4 shrink-0 text-[var(--signal)]" aria-hidden />
                      <span>{row.trove}</span>
                    </span>
                  </td>
                  <td className="border-l border-[var(--border)] px-5 py-4 align-top text-muted-foreground">
                    <span className="flex items-start gap-2">
                      <Minus className="mt-0.5 size-3.5 shrink-0 text-muted-foreground/50" aria-hidden />
                      <span>{row.supermemory}</span>
                    </span>
                  </td>
                  <td className="border-l border-[var(--border)] px-5 py-4 align-top text-muted-foreground">
                    <span className="flex items-start gap-2">
                      <Minus className="mt-0.5 size-3.5 shrink-0 text-muted-foreground/50" aria-hidden />
                      <span>{row.mem0}</span>
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </section>
  );
}
