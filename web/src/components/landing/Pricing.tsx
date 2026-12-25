import { useState } from "react";
import { Grid } from "@astryxdesign/core/Grid";
import { ArrowRight, ArrowUpRight, Check, Server } from "lucide-react";
import { Button } from "@/components/ui/button";
import { EnterpriseForm } from "@/components/landing/EnterpriseForm";
import { SITE } from "@/content/landing";
import { foundingOffer, MB, OFFERS, yearlySaving } from "@/content/pricing";

const { free, pro } = OFFERS;
const savingsPercent = Math.round(100 * yearlySaving / (12 * pro.priceUsdMonthly));
const format = (n: number) => n.toLocaleString("en-US");
const plans = [free, pro];

function Plan({ plan, annual, signup }: { plan: typeof free | typeof pro; annual: boolean; signup: string }) {
  const paid = plan.id === "pro";
  const yearly = paid && annual;
  return (
    <article className="plan flex flex-col p-5 sm:p-8 lg:p-10">
      <h3 className="flex items-center justify-between text-2xl font-medium tracking-tight">{plan.name}</h3>
      <p className="mt-1 text-pretty text-sm text-muted-foreground">
        {paid ? "Handle more lookups as your app grows." : "Try shared memory in your app."}
      </p>
      <p className="mt-6 font-display text-4xl font-medium tracking-tighter tabular-nums" aria-live={paid ? "polite" : undefined}>
        ${yearly ? plan.priceUsdYearly : plan.priceUsdMonthly}
        <small className="ml-2 font-sans text-sm font-normal tracking-normal text-muted-foreground">
          / {yearly ? "year" : "month"}
        </small>
      </p>
      <p className="mt-2 text-sm text-muted-foreground">
        {!paid ? "No credit card required." : yearly
          ? `$${plan.priceUsdYearly / 12}/month, billed annually. Save $${yearlySaving}.`
          : `Or $${plan.priceUsdYearly}/year. Save $${yearlySaving}.`}
      </p>
      <ul className="my-6 space-y-3 border-t pt-5 text-sm">
        <li className="flex items-center gap-2.5">
          <Check aria-hidden className="size-4 shrink-0 text-primary" />
          <strong className="font-semibold">{format(plan.monthlyRecallLimit)} lookups per month</strong>
        </li>
        <li className="flex items-center gap-2.5">
          <Check aria-hidden className="size-4 shrink-0 text-primary" />
          {format(plan.noteLimit)} active notes and {plan.importBytesLimit / MB} MB of imported text
        </li>
        <li className="flex items-center gap-2.5">
          <Check aria-hidden className="size-4 shrink-0 text-primary" />
          {format(plan.monthlyChatLimit)} AI graph chats per month
        </li>
      </ul>
      <Button asChild className={`mt-auto h-12 gap-3 text-base font-semibold ${paid ? "ink-button" : "bg-(--signal) text-black hover:bg-(--signal-strong)"}`}>
        <a href={signup}>{paid ? "Start free, then upgrade" : "Start free"} <ArrowRight aria-hidden /></a>
      </Button>
    </article>
  );
}

export function Pricing({ signup }: { signup: string }) {
  const [annual, setAnnual] = useState(false);
  return (
    <section id="pricing" className="site-width border-t py-10 sm:py-16" aria-labelledby="pricing-heading">
      <header className="mb-7 flex flex-wrap items-center justify-between gap-4">
        <h2 id="pricing-heading" className="site-heading">Pricing</h2>
        <fieldset className="flex rounded-md border p-1 text-sm">
          <legend className="sr-only">Pro billing interval</legend>
          {["Monthly", "Annual"].map((period) => (
            <button
              key={period}
              type="button"
              className="rounded-sm px-3 py-2 font-medium aria-pressed:bg-muted aria-pressed:text-primary"
              aria-pressed={annual === (period === "Annual")}
              onClick={() => setAnnual(period === "Annual")}
            >
              {period}{period === "Annual" && ` (save ${savingsPercent}%)`}
            </button>
          ))}
        </fieldset>
      </header>
      <section className="paper plans" aria-label="Hosted plans">
        {plans.map((plan) => <Plan key={plan.id} plan={plan} annual={annual} signup={signup} />)}
      </section>
      <p className="mt-5 text-pretty text-sm leading-relaxed text-muted-foreground">
        A lookup is one question an agent asks Trove. Each AI graph chat uses one too. Monthly limits reset on the first at midnight UTC.
      </p>
      <article id="enterprise" className="mt-10 border bg-card p-5 sm:p-7 lg:p-10" aria-labelledby="enterprise-heading">
        <Grid columns={{ minWidth: 300, max: 2 }} gap={8}>
          <header>
            <h3 id="enterprise-heading" className="text-xl font-medium tracking-tight">Enterprise</h3>
            <p className="mt-4 font-display text-5xl font-medium tracking-tighter text-primary">Custom</p>
            <p className="mt-4 max-w-sm text-pretty text-muted-foreground">
              For companies that want shared team spaces, higher limits or help running Trove on their own servers.
            </p>
            <p className="mt-6 text-sm text-muted-foreground">
              Prefer email? <a className="text-foreground underline underline-offset-4 hover:text-primary" href={`mailto:${SITE.contact}?subject=Trove%20Enterprise`}>{SITE.contact}</a>
            </p>
          </header>
          <EnterpriseForm />
        </Grid>
      </article>
      <aside className="flex flex-wrap items-center justify-between gap-4 border-b py-8">
        <header>
          <h3 className="flex items-center gap-2 text-lg font-medium tracking-tight">
            <Server className="size-4 text-muted-foreground" aria-hidden /> Self-host Trove
          </h3>
          <p className="mt-1 text-pretty text-sm text-muted-foreground">
            Run it free on your own PostgreSQL database under the MIT license, with a separate graph for each customer if you need one. You cover hosting, storage and model costs.
          </p>
        </header>
        <a className="inline-flex items-center gap-1.5 text-sm font-medium text-primary hover:underline" href={SITE.github + "/blob/main/docs/deployment.md"}>
          Deployment guide <ArrowUpRight aria-hidden className="size-4" />
        </a>
      </aside>
      <p className="mt-5 text-pretty text-xs leading-relaxed text-muted-foreground">
        Prices in USD. Local tax is calculated at checkout. Paid plans renew until cancelled. {foundingOffer}
      </p>
    </section>
  );
}
