import { Check, Database, GitMerge, Layers, Minus, ShieldCheck } from "lucide-react";
import { COMPARISON, VERBS } from "@/content/landing";

const TELEMETRY_CARDS = [
  {
    icon: Database,
    label: "Storage Engine",
    title: "Postgres + pgvector",
    detail: "Partial HNSW halfvec indexes with scoped isolation on standard PostgreSQL — zero separate vector SaaS.",
  },
  {
    icon: GitMerge,
    label: "Retrieval Pipeline",
    title: "Hybrid + 1-hop + ACT-R",
    detail: "Lexical FTS + semantic vector recall + 1-hop graph expansion + ACT-R activation decay inside your token budget.",
  },
  {
    icon: Layers,
    label: "Protocol Surface",
    title: "MCP 2026-07-28",
    detail: "Streamable HTTP & OAuth 2.1. Connects cleanly to Claude Code, Codex, Cursor, claude.ai, and custom agents.",
  },
  {
    icon: ShieldCheck,
    label: "Ownership & Portability",
    title: "AGPL-3.0 Open Source",
    detail: "Self-host anywhere with Docker + Postgres, plus 1-click full Obsidian vault Markdown export anytime.",
  },
] as const;

export function ArchitectureSection() {
  return (
    <section id="architecture" aria-labelledby="architecture-heading" className="border-t border-[var(--border)] bg-[#090c11]">
      <div className="mx-auto w-full max-w-7xl px-6 py-24 md:py-28 2xl:max-w-[88rem]">
        <header className="max-w-2xl">
          <p className="font-mono text-[11px] uppercase tracking-[0.16em] text-[var(--signal)]">
            Architecture
          </p>
          <h2
            id="architecture-heading"
            className="mt-3 text-balance text-[clamp(1.85rem,3.6vw,2.75rem)] font-medium leading-[1.06] tracking-[-0.035em]"
          >
            Built like a database, not a prompt hack.
          </h2>
          <p className="mt-4 text-pretty text-[16.5px] leading-relaxed text-muted-foreground">
            Open infrastructure with a seven-verb MCP contract. Inspect every row in Postgres, inspect every node in 3D, or export your entire graph to Markdown.
          </p>
        </header>

        {/* 4-column continuous hairline telemetry strip */}
        <div className="mt-12 grid grid-cols-1 overflow-hidden rounded-[14px] border border-[var(--border)] bg-[#0d1016] sm:grid-cols-2 lg:grid-cols-4">
          {TELEMETRY_CARDS.map((card, i) => {
            const Icon = card.icon;
            return (
              <div
                key={card.title}
                className={`flex flex-col justify-between p-6 ${
                  i > 0 ? "border-t border-[var(--border)] sm:border-t-0" : ""
                } ${i >= 2 ? "sm:border-t lg:border-t-0" : ""} ${
                  i % 2 === 1 ? "sm:border-l" : ""
                } ${i > 0 ? "lg:border-l" : ""}`}
              >
                <div>
                  <div className="flex items-center justify-between">
                    <span className="font-mono text-[10.5px] uppercase tracking-[0.13em] text-muted-foreground">
                      {card.label}
                    </span>
                    <Icon className="size-4 text-[var(--signal)]" aria-hidden />
                  </div>
                  <h3 className="mt-4 font-display text-[19px] font-medium tracking-[-0.02em] text-foreground">
                    {card.title}
                  </h3>
                  <p className="mt-2.5 text-[13.5px] leading-relaxed text-muted-foreground">
                    {card.detail}
                  </p>
                </div>
                <div className="mt-5 font-mono text-[10.5px] text-[var(--signal)]/80 tnum">
                  0{i + 1} / SPEC
                </div>
              </div>
            );
          })}
        </div>

        {/* 7-verb MCP surface bar */}
        <div className="mt-6 overflow-hidden rounded-[12px] border border-[var(--border)] bg-[#0b0e14]">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] px-5 py-3">
            <span className="font-mono text-[11px] uppercase tracking-[0.14em] text-foreground/90">
              7-Verb MCP Toolset
            </span>
            <span className="font-mono text-[11px] text-muted-foreground">
              Read-only keys expose recall, grep &amp; read · write keys unlock full graph mutations
            </span>
          </div>
          <div className="grid grid-cols-1 divide-y divide-[var(--border)] sm:grid-cols-2 sm:divide-y-0 lg:grid-cols-7 lg:divide-x">
            {VERBS.map((item) => (
              <div key={item.verb} className="p-4">
                <code className="font-mono text-[12.5px] font-medium text-[var(--signal)]">{item.verb}</code>
                <p className="mt-1.5 text-[12.5px] leading-snug text-muted-foreground">{item.body}</p>
              </div>
            ))}
          </div>
        </div>

        {/* Surgical 3-column comparison table */}
        <div className="mt-16">
          <div className="flex flex-wrap items-end justify-between gap-4">
            <div>
              <h3 className="font-display text-[clamp(1.4rem,2.6vw,1.95rem)] font-medium tracking-[-0.03em]">
                Why a living graph beats static files and silos
              </h3>
              <p className="mt-2 max-w-2xl text-[15px] text-muted-foreground">
                Flat Markdown works for one repo and one tool. Built-in vendor memory traps your context in one app. Trove sits underneath every agent.
              </p>
            </div>
          </div>

          <div className="mt-8 overflow-x-auto rounded-[14px] border border-[var(--border)] bg-[#0b0e14]">
            <table className="w-full min-w-[680px] border-collapse text-left text-[14px]">
              <thead>
                <tr className="border-b border-[var(--border)] bg-[#0d1016]">
                  <th scope="col" className="w-[24%] px-5 py-4 font-mono text-[11px] font-normal uppercase tracking-[0.12em] text-muted-foreground">
                    Capability
                  </th>
                  <th
                    scope="col"
                    className="w-[28%] border-l border-[var(--border)] bg-[var(--signal)]/[0.06] px-5 py-4 font-mono text-[11.5px] font-medium uppercase tracking-[0.12em] text-[var(--signal-strong)]"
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
                    <th scope="row" className="px-5 py-4 font-medium text-foreground">
                      {row.label}
                    </th>
                    <td className="border-l border-[var(--border)] bg-[var(--signal)]/[0.04] px-5 py-4 text-foreground">
                      <span className="flex items-start gap-2.5">
                        <Check className="mt-0.5 size-4 shrink-0 text-[var(--signal)]" aria-hidden />
                        <span>{row.trove}</span>
                      </span>
                    </td>
                    <td className="border-l border-[var(--border)] px-5 py-4 text-muted-foreground">
                      <span className="flex items-start gap-2">
                        <Minus className="mt-0.5 size-3.5 shrink-0 text-muted-foreground/50" aria-hidden />
                        <span>{row.markdown}</span>
                      </span>
                    </td>
                    <td className="border-l border-[var(--border)] px-5 py-4 text-muted-foreground">
                      <span className="flex items-start gap-2">
                        <Minus className="mt-0.5 size-3.5 shrink-0 text-muted-foreground/50" aria-hidden />
                        <span>{row.silos}</span>
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </section>
  );
}
