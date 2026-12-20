import { useState } from "react";
import { Grid } from "@astryxdesign/core/Grid";
import { ArrowRight, ArrowUpRight, Calculator, Check, ChevronDown, Server, TableProperties } from "lucide-react";
import { Button } from "@/components/ui/button";
import { SITE } from "@/content/landing";
import { estimateUsage, foundingOffer, MB, OFFERS, yearlySaving } from "@/content/pricing";

const { free, pro } = OFFERS;
const savingsPercent = Math.round(100 * yearlySaving / (12 * pro.priceUsdMonthly));
const format = (n: number) => n.toLocaleString("en-US");
const plans = [free, pro];

function Plan({ plan, annual, signup }: { plan: typeof free | typeof pro; annual: boolean; signup: string }) {
  const paid = plan.id === "pro";
  const yearly = paid && annual;
  return (
    <article className={`flex flex-col rounded-lg border p-5 sm:p-7 ${paid ? "border-input bg-card" : ""}`}>
      <h3 className="text-xl font-medium tracking-tight">{plan.name}</h3>
      <p className="mt-1 text-pretty text-sm text-muted-foreground">
        {paid ? "Serve more requests across a larger knowledge base." : "Trace your first lookup back to its source."}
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
      <Button asChild variant={paid ? "outline" : "default"} className="mt-auto h-11 gap-3 font-semibold">
        <a href={signup}>{paid ? "Start free, then upgrade" : "Start free"} <ArrowRight aria-hidden /></a>
      </Button>
    </article>
  );
}

const fields = [
  { name: "tickets", label: "Tickets per day", value: 20, max: 1_000_000 },
  { name: "days", label: "Days per month", value: 20, min: 1, max: 31 },
  { name: "calls", label: "Lookups per ticket", value: 2, step: 0.01, max: 1_000 },
  { name: "chats", label: "AI graph chats per month", value: 20, max: 1_000_000 },
];

function UsageEstimate() {
  const [usage, setUsage] = useState<ReturnType<typeof estimateUsage> | null>(() =>
    estimateUsage(fields[0].value, fields[1].value, fields[2].value, fields[3].value),
  );

  return (
    <details className="group border-b">
      <summary className="flex cursor-pointer list-none items-center gap-3 py-5 text-sm font-medium">
        <Calculator className="size-4 text-muted-foreground" aria-hidden />
        Estimate monthly usage
        <ChevronDown className="ml-auto size-4 group-open:rotate-180" aria-hidden />
      </summary>
      <form className="pb-6" onSubmit={(event) => event.preventDefault()} onChange={(event) => {
        const form = event.currentTarget;
        if (!form.checkValidity()) return setUsage(null);
        const data = new FormData(form);
        setUsage(estimateUsage(
          Number(data.get("tickets")), Number(data.get("days")),
          Number(data.get("calls")), Number(data.get("chats")),
        ));
      }}>
        <Grid columns={{ minWidth: 165, max: 4 }} gap={4}>
          {fields.map(({ name, label, value, min, max, step }) => (
            <label key={name} className="flex flex-col justify-between gap-2 text-sm text-muted-foreground">
              {label}
              <input type="number" name={name} defaultValue={value} min={min ?? 0} max={max} step={step ?? 1} required
                className="min-w-0 rounded-md border border-input bg-card px-3 py-2 text-base text-foreground tabular-nums invalid:border-destructive" />
            </label>
          ))}
        </Grid>
        <output className="mt-5 block text-base font-medium" aria-live="polite">
          {usage === null ? "Enter a valid number in each field." : <>
            {format(usage.lookups)} {usage.lookups === 1 ? "lookup" : "lookups"} per month.{" "}
            {usage.plan ? `${usage.plan.name} covers this volume.` : "This exceeds the monthly limits of both hosted plans."}
            {usage.plan === pro && usage.lookups <= free.monthlyRecallLimit && ` Free includes only ${free.monthlyChatLimit} AI chats.`}
            {!usage.plan && usage.chats > pro.monthlyChatLimit && ` Pro includes ${format(pro.monthlyChatLimit)} AI chats.`}
            {!usage.plan && usage.lookups > pro.monthlyRecallLimit && ` Pro includes ${format(pro.monthlyRecallLimit)} lookups.`}
          </>}
        </output>
        <p className="mt-1 text-pretty text-sm text-muted-foreground">
          Each AI graph chat uses one lookup and one chat. This estimate excludes other traffic and storage limits.
        </p>
      </form>
    </details>
  );
}

const limits = [
  ["Monthly lookups", format(free.monthlyRecallLimit), format(pro.monthlyRecallLimit)],
  ["Monthly AI graph chats", format(free.monthlyChatLimit), format(pro.monthlyChatLimit)],
  ["Active notes", format(free.noteLimit), format(pro.noteLimit)],
  ["Imported text", `${free.importBytesLimit / MB} MB`, `${pro.importBytesLimit / MB} MB`],
  ["Media storage", `${free.storageBytesLimit / MB} MB`, `${pro.storageBytesLimit / MB} MB`],
  ["Per media file", `${free.maxFileBytes / MB} MB`, `${pro.maxFileBytes / MB} MB`],
  ["Monthly media uploads", format(free.monthlyMediaIngestLimit), format(pro.monthlyMediaIngestLimit)],
];

function CompareLimits() {
  return (
    <details className="group border-b">
      <summary className="flex cursor-pointer list-none items-center gap-3 py-5 text-sm font-medium">
        <TableProperties className="size-4 text-muted-foreground" aria-hidden />
        Compare all limits
        <ChevronDown className="ml-auto size-4 group-open:rotate-180" aria-hidden />
      </summary>
      <table aria-label="Hosted plan limits" className="w-full text-right text-xs tabular-nums sm:text-sm">
        <thead>
          <tr className="border-b">
            <th scope="col" className="py-3 text-left font-medium">Included usage</th>
            {plans.map((plan) => <th key={plan.id} scope="col" className="w-1/4 font-medium">{plan.name}</th>)}
          </tr>
        </thead>
        <tbody>
          {limits.map(([resource, starter, paid]) => (
            <tr key={resource} className="border-b last:border-b-0">
              <th scope="row" className="py-3 pr-2 text-left font-normal text-muted-foreground">{resource}</th>
              <td>{starter}</td>
              <td>{paid}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="py-4 text-pretty text-xs leading-relaxed text-muted-foreground sm:text-sm">
        Monthly allowances reset on the first of each month at midnight UTC. Notes, text and media count toward storage while you keep them.
        Media limits apply where uploads are enabled.
      </p>
    </details>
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
      <Grid columns={{ minWidth: 310, max: 2 }} gap={5}>
        {plans.map((plan) => <Plan key={plan.id} plan={plan} annual={annual} signup={signup} />)}
      </Grid>
      <p className="mt-5 text-pretty text-sm leading-relaxed text-muted-foreground">
        At two lookups per support ticket, Free covers up to {format(free.monthlyRecallLimit / 2)} tickets a month and Pro covers {format(pro.monthlyRecallLimit / 2)}.
        Each AI graph chat uses one of those lookups.
      </p>
      <UsageEstimate />
      <CompareLimits />
      <aside className="flex flex-wrap items-center justify-between gap-4 border-b py-6">
        <header>
          <h3 className="flex items-center gap-2 text-lg font-medium tracking-tight">
            <Server className="size-4 text-muted-foreground" aria-hidden /> Self-host Trove
          </h3>
          <p className="mt-1 text-pretty text-sm text-muted-foreground">
            Run it on your own PostgreSQL database. The MIT license is free. You cover hosting, storage and model costs.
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
