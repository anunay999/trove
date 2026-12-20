import { useEffect, useRef, useState } from "react";
import { Grid } from "@astryxdesign/core/Grid";
import { HStack } from "@astryxdesign/core/Stack";
import { ArrowRight, ArrowUpRight, FileText, ListChecks, Plus, ReceiptText, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { CopyButton } from "@/components/landing/CopyButton";
import { Pricing } from "@/components/landing/Pricing";
import { ReceiptExample } from "@/components/landing/ReceiptExample";
import { Brand, SiteHeader } from "@/components/landing/SiteHeader";
import { FAQ, SITE, STEPS } from "@/content/landing";

const STEP_ICONS = [FileText, ListChecks, Search, ReceiptText];

function Hero() {
  const hero = useRef<HTMLElement>(null);
  const [sources, setSources] = useState(false);

  function inspectLookup() {
    setSources(!sources);
    const sample = document.getElementById("sample-lookup");
    sample?.focus({ preventScroll: true });
    sample?.scrollIntoView({ block: "nearest" });
  }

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
            <p className="text-xs font-medium text-primary sm:text-sm">Open-source context infrastructure for AI apps</p>
            <h1 id="hero-title" className="mt-3 text-balance font-medium tracking-tighter sm:mt-4">{SITE.tagline}</h1>
            <p className="mt-4 max-w-lg text-pretty leading-relaxed text-muted-foreground sm:mt-6 sm:text-lg">{SITE.description}</p>
            <section className="mt-6 text-xs sm:mt-8 sm:text-sm" aria-label="Get started">
              <HStack gap={4} align="center" wrap="wrap">
                <Button type="button" onClick={inspectLookup} aria-controls="lookup-sources" aria-expanded={sources}
                  className="h-11 gap-2 px-3 text-xs font-semibold sm:px-4 sm:text-sm lg:gap-3 lg:px-5">
                  <strong className="font-semibold lg:hidden">{sources ? "Compare rules" : "Inspect sample"}</strong>
                  <strong className="hidden font-semibold lg:inline">{sources ? "Compare the policies" : "Inspect a sample lookup"}</strong>
                  <ArrowRight aria-hidden />
                </Button>
                <a href={SITE.api} className="inline-flex min-h-11 items-center gap-1.5 font-medium hover:text-primary">
                  <span className="lg:hidden">API example</span>
                  <span className="hidden lg:inline">Run the API example</span>
                  <ArrowUpRight className="size-4" aria-hidden />
                </a>
              </HStack>
            </section>
            <aside className="mt-3 flex flex-wrap items-center gap-x-3 text-xs text-muted-foreground sm:mt-5 sm:text-sm">
              <a className="hover:underline" href="/docs/#connect">Claude Code, Codex or Cursor?</a>
              <CopyButton />
            </aside>
          </header>
          <ReceiptExample sources={sources} onToggle={() => setSources(!sources)} />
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
    // Web fonts can shift the section after the async homepage has mounted.
    const hash = window.location.hash;
    if (!hash) return;
    const target = document.getElementById(hash.slice(1));
    if (!target) return;
    void document.fonts.ready.then(() => {
      if (target.isConnected && window.location.hash === hash) {
        target.scrollIntoView({ behavior: "instant" });
      }
    });
  }, []);

  return (
    <main className="landing-shell antialiased">
      <SiteHeader appUrl={appUrl} page="home" />
      <Hero />
      <section id="features" className="site-width border-t py-10 sm:py-16" aria-labelledby="steps-heading">
        <header className="mb-8 flex flex-wrap items-center justify-between gap-3">
          <h2 id="steps-heading" className="site-heading">How Trove works</h2>
          <a href={SITE.docs} className="inline-flex items-center gap-2 text-sm text-muted-foreground hover:text-primary">
            Read the docs <ArrowRight aria-hidden className="size-4" />
          </a>
        </header>
        <Grid columns={{ minWidth: 460, max: 2 }} gap={8}>
          {[0, 2].map((start) => (
            <Grid key={start} columns={{ minWidth: 210, max: 2 }} gap={8}>
              {STEPS.slice(start, start + 2).map((step, i) => {
                const Icon = STEP_ICONS[start + i];
                return (
                  <article key={step.title} className="flex items-start gap-3 sm:block">
                    <Icon aria-hidden className="mt-1 size-5 shrink-0 text-primary sm:mt-0 sm:mb-3" />
                    <section>
                      <h3 className="text-lg font-medium tracking-tight">{step.title}</h3>
                      <p className="mt-1.5 text-pretty text-sm leading-relaxed text-muted-foreground">{step.body}</p>
                    </section>
                  </article>
                );
              })}
            </Grid>
          ))}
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
