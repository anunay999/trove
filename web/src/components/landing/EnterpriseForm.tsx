import { useState, type FormEvent } from "react";
import { ArrowRight, Check } from "lucide-react";
import { Button } from "@/components/ui/button";
import { SITE } from "@/content/landing";

const field = "mt-2 w-full rounded-md border border-input bg-background px-3 py-2.5 text-base text-foreground";

export function EnterpriseForm() {
  const [state, setState] = useState<"idle" | "sending" | "sent" | "failed">("idle");

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const lead = Object.fromEntries(new FormData(event.currentTarget));
    setState("sending");
    try {
      const response = await fetch("/v1/leads", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(lead),
      });
      setState(response.ok ? "sent" : "failed");
    } catch {
      setState("failed");
    }
  }

  if (state === "sent") return (
    <p role="status" className="flex items-center gap-3 self-center text-lg">
      <Check aria-hidden className="size-5 shrink-0 text-primary" /> Thanks. We'll reply by email.
    </p>
  );
  return (
    <form onSubmit={send} className="space-y-4 text-sm font-medium">
      <label className="block">Work email<input name="email" type="email" autoComplete="email" maxLength={254} required className={field} /></label>
      <label className="block">Company<input name="company" autoComplete="organization" maxLength={120} required className={field} /></label>
      <label className="block">What do you want Trove to do?
        <textarea name="message" rows={3} maxLength={2000} required className={field + " resize-y"} />
      </label>
      <Button type="submit" disabled={state === "sending"} className="h-12 w-full gap-3 bg-foreground text-base font-semibold text-background hover:bg-(--signal-strong)">
        {state === "sending" ? "Sending" : <>Contact us <ArrowRight aria-hidden /></>}
      </Button>
      <p role="alert" className="font-normal text-muted-foreground empty:hidden">
        {state === "failed" && <>That didn't send. Try again, or email <a className="text-foreground underline underline-offset-4" href={`mailto:${SITE.contact}`}>{SITE.contact}</a>.</>}
      </p>
    </form>
  );
}

