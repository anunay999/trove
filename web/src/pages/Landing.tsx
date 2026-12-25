import { useEffect, useRef } from "react";
import { Grid } from "@astryxdesign/core/Grid";
import { HStack } from "@astryxdesign/core/Stack";
import { ArrowDown, ArrowRight, ArrowUpRight, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { CopyButton } from "@/components/landing/CopyButton";
import { CorrectionDemo } from "@/components/landing/CorrectionDemo";
import { Pricing } from "@/components/landing/Pricing";
import { UseCases } from "@/components/landing/UseCases";
import { Brand, SiteHeader } from "@/components/landing/SiteHeader";
import { FAQ, LOOP, LOOP_HEADING, SITE } from "@/content/landing";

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
            <h1 id="hero-title" className="text-balance font-medium tracking-tighter">
              {SITE.tagline[0]} <em className="text-primary not-italic sm:block">{SITE.tagline[1]}</em>
            </h1>
            <p className="mt-4 max-w-lg text-pretty leading-relaxed text-muted-foreground sm:mt-6 sm:text-lg">{SITE.lead}</p>
            <section className="mt-6 text-xs sm:mt-8 sm:text-sm" aria-label="Get started">
              <HStack gap={4} align="center" wrap="wrap">
                <Button asChild className="h-11 gap-2 px-3 text-xs font-semibold sm:px-4 sm:text-sm lg:gap-3 lg:px-5">
                  <a href={signup}>Start building free <ArrowRight aria-hidden /></a>
                </Button>
                <a href="#use-cases" className="inline-flex min-h-11 items-center gap-1.5 font-medium hover:text-primary">
                  See what it can do <ArrowDown className="size-4" aria-hidden />
                </a>
              </HStack>
            </section>
            <aside className="mt-3 flex flex-wrap items-center gap-x-3 text-xs text-muted-foreground sm:mt-5 sm:text-sm">
              <a className="hover:underline" href="/docs/#connect">Claude Code, Codex or Cursor?</a>
              <CopyButton />
            </aside>
          </header>
          <CorrectionDemo />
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
      <Hero signup={signup} />
      <UseCases />
      <section id="features" className="site-width border-t py-10 sm:py-16" aria-labelledby="loop-heading">
        <header className="mb-6 flex flex-wrap items-end justify-between gap-3 sm:mb-8">
          <h2 id="loop-heading" className="site-heading max-w-md text-balance">{LOOP_HEADING}</h2>
          <a href={SITE.api} className="inline-flex items-center gap-2 text-sm text-muted-foreground hover:text-primary">
            Run the API example <ArrowUpRight aria-hidden className="size-4" />
          </a>
        </header>
        <table className="loop w-full text-left">
          <thead className="text-sm text-muted-foreground">
            <tr><th scope="col"><span className="sr-only">When</span></th><th scope="col">Trove</th><th scope="col">Your team</th></tr>
          </thead>
          <tbody>
            {LOOP.map((row) => (
              <tr key={row.when}>
                <th scope="row" className="text-lg font-medium tracking-tight">{row.when}</th>
                <td data-who="Trove" className="text-pretty text-muted-foreground">{row.trove}</td>
                <td data-who="Your team" className="text-pretty">{row.team}</td>
              </tr>
            ))}
          </tbody>
        </table>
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
