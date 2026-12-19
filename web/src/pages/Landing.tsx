import { useEffect, useRef } from "react";
import { Grid } from "@astryxdesign/core/Grid";
import { HStack } from "@astryxdesign/core/Stack";
import { ArrowRight, FileText, GitBranch, History, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { CopyButton } from "@/components/landing/CopyButton";
import { Pricing } from "@/components/landing/Pricing";
import { ReceiptExample } from "@/components/landing/ReceiptExample";
import { Brand, SiteHeader } from "@/components/landing/SiteHeader";
import { FAQ, SITE, STEPS } from "@/content/landing";

const STEP_ICONS = [FileText, History, GitBranch];

function Hero({ signup }: { signup: string }) {
  const hero = useRef<HTMLElement>(null);

  useEffect(() => {
    const surface = hero.current!;
    const motion = window.matchMedia("(hover: hover) and (pointer: fine) and (prefers-reduced-motion: no-preference)");
    function reset() {
      surface.removeAttribute("data-lit");
    }
    function move(event: PointerEvent) {
      if (!motion.matches || event.pointerType !== "mouse") return reset();
      const bounds = surface.getBoundingClientRect();
      surface.style.setProperty("--light-x", `${event.clientX - bounds.left}px`);
      surface.style.setProperty("--light-y", `${event.clientY - bounds.top}px`);
      surface.setAttribute("data-lit", "");
    }
    surface.addEventListener("pointermove", move);
    surface.addEventListener("pointerleave", reset);
    window.addEventListener("scroll", reset);
    return () => {
      surface.removeEventListener("pointermove", move);
      surface.removeEventListener("pointerleave", reset);
      window.removeEventListener("scroll", reset);
    };
  }, []);

  return (
    <section ref={hero} className="site-hero relative isolate overflow-clip" aria-labelledby="hero-title">
      <article className="site-width">
        <Grid columns={{ minWidth: 365, max: 2 }} gap={10} align="center">
          <header>
            <p className="text-xs font-medium text-primary sm:text-sm">Open-source infrastructure for AI apps</p>
            <h1 id="hero-title" className="mt-3 text-balance font-medium tracking-tighter sm:mt-4">{SITE.tagline}</h1>
            <p className="mt-4 max-w-lg text-pretty leading-relaxed text-muted-foreground sm:mt-6 sm:text-lg">{SITE.description}</p>
            <section className="mt-6 text-xs sm:mt-8 sm:text-sm" aria-label="Get started">
              <HStack gap={4} align="center" wrap="wrap">
                <Button asChild className="h-11 gap-2 px-3 text-xs font-semibold sm:gap-4 sm:px-5 sm:text-sm">
                  <a href={signup}>Start free <ArrowRight aria-hidden /></a>
                </Button>
                <CopyButton />
              </HStack>
            </section>
          </header>
          <ReceiptExample />
        </Grid>
      </article>
    </section>
  );
}

export function Landing() {
  const { protocol, host } = window.location;
  const appUrl = `${protocol}//app.${host.replace(/^www\./, "")}/`;
  const signup = appUrl + "#signup";

  useEffect(() => {
    // Links from the guides can arrive before the async homepage has mounted.
    const anchor = window.location.hash.slice(1);
    if (anchor) document.getElementById(anchor)?.scrollIntoView();
  }, []);

  return (
    <main className="landing-shell antialiased">
      <SiteHeader appUrl={appUrl} page="home" />
      <Hero signup={signup} />
      <section id="features" className="site-width border-t py-10 sm:py-16" aria-labelledby="steps-heading">
        <h2 id="steps-heading" className="site-heading mb-8">How it works</h2>
        <Grid columns={{ minWidth: 235, max: 3 }} gap={8}>
          {STEPS.map((step, i) => {
            const Icon = STEP_ICONS[i];
            return (
              <article key={step.title}>
                <Icon aria-hidden className="mb-3 size-5 text-muted-foreground" />
                <h3 className="text-lg font-medium tracking-tight">{step.title}</h3>
                <p className="mt-2 text-pretty text-muted-foreground">
                  {step.body} {i === STEPS.length - 1 && <a href={SITE.api} className="text-primary hover:underline">See the API &rarr;</a>}
                </p>
              </article>
            );
          })}
        </Grid>
      </section>
      <Pricing signup={signup} />
      <section id="faq" className="site-width border-t py-10 sm:py-16" aria-labelledby="faq-heading">
        <Grid columns={{ minWidth: 330, max: 2 }} gap={6}>
          <h2 id="faq-heading" className="site-heading">Common questions</h2>
          <article>
            {FAQ.map(({ q, a }) => (
              <details key={q} name="questions" className="group border-b">
                <summary className="flex cursor-pointer list-none items-center justify-between gap-4 py-4 font-medium">
                  {q} <Plus aria-hidden className="size-4 shrink-0 group-open:rotate-45" />
                </summary>
                <p className="pb-5 text-muted-foreground">{a}</p>
              </details>
            ))}
          </article>
        </Grid>
      </section>
      <section className="site-width flex flex-wrap items-center justify-between gap-5 border-t py-12">
        <header>
          <h2 className="text-2xl font-medium tracking-tight">Using a coding assistant?</h2>
          <p className="mt-2 text-muted-foreground">
            Connect Claude Code, Cursor or Codex. <a href="/docs/#connect" className="text-primary hover:underline">Get the setup guide</a>
          </p>
        </header>
        <Button asChild className="h-11 gap-4 px-5 font-semibold">
          <a href={signup}>Start free <ArrowRight aria-hidden /></a>
        </Button>
      </section>
      <footer className="site-width flex flex-wrap items-center justify-between gap-6 border-t py-8">
        <Brand />
        <nav aria-label="Footer" className="flex flex-wrap gap-x-5 gap-y-3 text-sm text-muted-foreground">
          <a href={SITE.docs}>Docs</a>
          <a href={SITE.api}>API</a>
          <a href="#pricing">Pricing</a>
          <a href={SITE.github}>GitHub</a>
          <a href="/skills.md">Skills</a>
          <a href="/llms.txt">llms.txt</a>
          <a href={appUrl + "#connect"}>Connect with API key</a>
          <a href="/terms">Terms</a>
          <a href="/privacy">Privacy</a>
          <a href="/refund-policy">Refunds &amp; cancellation</a>
          <a href={`mailto:${SITE.contact}`}>Contact</a>
        </nav>
      </footer>
    </main>
  );
}
