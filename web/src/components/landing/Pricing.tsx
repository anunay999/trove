import { Check } from "lucide-react";

/**
 * The plans as the landing page shows them. Limits and prices must match
 * PLANS in src/billing.ts, which is what the server enforces.
 */
const TIERS = [
  {
    name: "Self-host",
    price: "Free",
    cadence: "forever",
    blurb: "The whole server, AGPL-licensed. Your Postgres, your keys.",
    points: ["Unlimited notes, imports, and recalls", "Every MCP client", "Dashboard and 3D graph explorer"],
  },
  {
    name: "Free",
    price: "$0",
    cadence: "hosted",
    blurb: "Try it with your agents in two minutes, no card required.",
    points: [
      "250 notes",
      "5 MB of imported text",
      "1,000 recalls a month",
      "Claude, Codex, Cursor, and any MCP client",
    ],
  },
  {
    name: "Pro",
    price: "$15",
    cadence: "a month · or $144/year",
    blurb: "For a working graph that every agent you run reads and writes.",
    points: [
      "5,000 notes",
      "250 MB of imported text",
      "25,000 recalls a month",
      "Supports an independent open-source project",
    ],
    featured: true,
  },
] as const;

export function Pricing({ onJoin }: { onJoin: () => void }) {
  return (
    <div>
      <h2 className="text-balance text-center text-3xl font-medium tracking-[-0.035em] md:text-4xl">Pricing</h2>
      <p className="mx-auto mt-3 max-w-md text-center text-sm text-muted-foreground">
        Run it yourself for free, or let us host it. Prices in US dollars; tax is added at checkout.
      </p>
      <div className="mt-10 grid gap-4 md:grid-cols-3">
        {TIERS.map((tier) => (
          <div
            key={tier.name}
            className={`flex flex-col rounded-xl border p-6 ${"featured" in tier ? "border-[var(--signal)] bg-[var(--card)]" : "border-border"}`}
          >
            <p className="font-mono text-[11px] uppercase tracking-[0.12em] text-muted-foreground">{tier.name}</p>
            <p className="mt-3 text-3xl font-medium tracking-tight">
              {tier.price}
              <span className="ml-1.5 text-sm font-normal text-muted-foreground">{tier.cadence}</span>
            </p>
            <p className="mt-2 text-sm text-muted-foreground">{tier.blurb}</p>
            <ul className="mt-5 flex flex-col gap-2 text-sm">
              {tier.points.map((point) => (
                <li key={point} className="flex items-start gap-2">
                  <Check className="mt-0.5 size-4 shrink-0 text-[var(--signal)]" />
                  {point}
                </li>
              ))}
            </ul>
            <div className="mt-6 flex-1" />
            {tier.name === "Self-host" ? (
              <a
                href="https://github.com/anunay999/trove"
                target="_blank"
                rel="noreferrer noopener"
                className="h-10 rounded-lg border border-border text-center text-sm leading-10 transition-colors hover:bg-secondary"
              >
                Get the code
              </a>
            ) : (
              <button
                type="button"
                onClick={onJoin}
                className="h-10 rounded-lg bg-[var(--cta-bg)] text-sm font-semibold text-[var(--cta-fg)] transition-opacity hover:opacity-90"
              >
                {tier.name === "Pro" ? "Start free, upgrade in the dashboard" : "Start free"}
              </button>
            )}
          </div>
        ))}
      </div>
      <p className="mt-6 text-center text-xs text-muted-foreground">
        Founding members who joined before paid plans keep Pro free until 31 March 2027, then $10/month.
      </p>
    </div>
  );
}
