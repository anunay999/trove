import { useState } from "react";
import { ArrowRight } from "lucide-react";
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
    <article className={paid ? "plan pro" : "plan"}>
      <h3>{plan.name}</h3>
      <p className="price" aria-live={paid ? "polite" : undefined}>
        ${yearly ? plan.priceUsdYearly : plan.priceUsdMonthly}<small>/ {yearly ? "year" : "month"}</small>
      </p>
      <ul className="space-y-1">
        <li><strong className="font-semibold">{format(plan.monthlyRecallLimit)} lookups</strong> a month</li>
        <li>{format(plan.noteLimit)} notes</li>
        <li>{plan.importBytesLimit / MB} MB of imports</li>
        <li>{format(plan.monthlyChatLimit)} graph chats a month</li>
      </ul>
      <Button asChild className="mt-auto h-12 gap-3 text-base font-semibold">
        <a href={signup}>{paid ? "Start free, then upgrade" : "Start free"} <ArrowRight aria-hidden /></a>
      </Button>
    </article>
  );
}

export function Pricing({ signup }: { signup: string }) {
  const [annual, setAnnual] = useState(false);
  return (
    <section id="pricing" className="site-width" aria-labelledby="pricing-heading">
      <header className="mb-8 flex flex-wrap items-end justify-between gap-4">
        <h2 id="pricing-heading">Pricing</h2>
        <fieldset className="flex text-sm">
          <legend className="sr-only">Pro billing interval</legend>
          {["Monthly", "Annual"].map((period) => (
            <button
              key={period}
              type="button"
              className="min-h-11 px-4 font-medium aria-pressed:bg-muted aria-pressed:text-primary"
              aria-pressed={annual === (period === "Annual")}
              onClick={() => setAnnual(period === "Annual")}
            >
              {period}{period === "Annual" && `, save ${savingsPercent}%`}
            </button>
          ))}
        </fieldset>
      </header>
      <section className="plans" aria-label="Plans">
        {plans.map((plan) => <Plan key={plan.id} plan={plan} annual={annual} signup={signup} />)}
        <article id="enterprise" className="plan" aria-labelledby="enterprise-heading">
          <h3 id="enterprise-heading">Enterprise</h3>
          <p>Shared team spaces, higher limits and help running Trove on your servers.</p>
          <EnterpriseForm />
        </article>
      </section>
      <p className="mt-5 max-w-4xl text-pretty text-sm text-muted-foreground">
        USD, plus local tax. Renews until cancelled. {foundingOffer}{" "}
        <a className="text-foreground underline underline-offset-4" href={SITE.github + "/blob/main/docs/deployment.md"}>Or run it yourself.</a>
      </p>
    </section>
  );
}
