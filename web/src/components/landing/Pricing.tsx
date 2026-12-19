import { useState } from "react";
import { Grid } from "@astryxdesign/core/Grid";
import { SITE } from "@/content/landing";

const plans = [
  {
    name: "Self-host",
    usage: "Unlimited notes and lookups on your own Postgres database.",
    storage: "Run the MIT-licensed server with Docker.",
  },
  {
    name: "Free",
    usage: "250 notes, 5 MB of imported text and 1,000 lookups per month.",
    storage: "30 graph chat answers per month. No card required.",
  },
  {
    name: "Pro",
    usage: "5,000 notes, 250 MB of imported text and 25,000 lookups per month.",
    storage: "1,000 graph chat answers per month, topic briefs and priority support.",
  },
] as const;

export function Pricing({ signup }: { signup: string }) {
  const [annual, setAnnual] = useState(true);
  return (
    <section id="pricing" className="site-width border-t py-10 sm:py-16" aria-labelledby="pricing-heading">
      <header className="mb-8 flex flex-wrap items-center justify-between gap-4">
        <h2 id="pricing-heading" className="site-heading">Pricing</h2>
        <nav aria-label="Pro billing interval" className="flex rounded-md border p-1 text-sm">
          {["Monthly", "Annual"].map((period) => (
            <button
              key={period}
              type="button"
              className="rounded-md px-3 py-2 aria-pressed:bg-primary aria-pressed:text-primary-foreground"
              aria-pressed={annual === (period === "Annual")}
              onClick={() => setAnnual(period === "Annual")}
            >
              {period}
            </button>
          ))}
        </nav>
      </header>
      <Grid columns={{ minWidth: 235, max: 3 }} gap={8}>
        {plans.map(({ name, usage, storage }) => (
          <article className="flex flex-col gap-3 border-t pt-5" key={name}>
            <h3 className="text-lg font-medium">{name}</h3>
            <p className="font-display text-3xl font-medium tracking-tight">
              {name === "Pro" ? (annual ? "$12" : "$15") : "$0"}
              <small className="ml-2 font-sans text-sm font-normal tracking-normal text-muted-foreground">
                {name === "Pro" && annual ? "/ month, billed $144 yearly" : "/ month"}
              </small>
            </p>
            <p className="mb-3 text-pretty text-sm leading-relaxed text-muted-foreground">{usage} {storage}</p>
            <a className="mt-auto text-sm font-medium text-primary hover:underline" href={name === "Self-host" ? SITE.github : signup}>
              {name === "Self-host" ? "Get the code" : name === "Free" ? "Start free" : "Start free, upgrade anytime"} &rarr;
            </a>
          </article>
        ))}
      </Grid>
      <p className="mt-8 text-pretty text-xs leading-relaxed text-muted-foreground">
        Founding members who joined before paid plans keep Pro free until March 31, 2027, then pay $10/month.
        Prices are in USD. Local tax is calculated at checkout. Paid plans renew until cancelled.
      </p>
    </section>
  );
}
