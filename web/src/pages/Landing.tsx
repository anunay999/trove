import { useEffect, useState } from "react";
import { Grid } from "@astryxdesign/core/Grid";
import { ArrowRight, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { CopyButton } from "@/components/landing/CopyButton";
import { CorrectionDemo } from "@/components/landing/CorrectionDemo";
import { CrossedOut, Stroke } from "@/components/landing/Stroke";
import { Pricing } from "@/components/landing/Pricing";
import { UseCases } from "@/components/landing/UseCases";
import { Brand, SiteHeader } from "@/components/landing/SiteHeader";
import { FAQ, SITE } from "@/content/landing";

export function Landing() {
  const [corrected, setCorrected] = useState(false);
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
    <main className="landing-shell press antialiased">
      <SiteHeader appUrl={appUrl} page="home" />
      <section className="site-hero" aria-labelledby="hero-title">
        <article className="site-width">
          {/* Faint until the visitor crosses something out, then it repaints at full strength. */}
          <Stroke key={String(corrected)} className={corrected ? "sweep lit" : "sweep"} seed={3} wait={0} />
          <header>
            <h1 id="hero-title">
              {SITE.tagline[0]} <em className="block text-primary not-italic">{SITE.tagline[1]}</em>
            </h1>
            <p>{SITE.lead}</p>
            <nav aria-label="Get started" className="flex flex-wrap items-center gap-x-6 gap-y-2">
              <Button asChild className="h-12 gap-5 px-6 text-base font-semibold">
                <a href={signup}>Start free <ArrowRight aria-hidden /></a>
              </Button>
              <a href="#enterprise" className="inline-flex min-h-11 items-center gap-2 font-medium hover:text-primary">
                Contact Enterprise
              </a>
            </nav>
            <aside className="mt-3 text-sm text-muted-foreground"><CopyButton /></aside>
          </header>
          <CorrectionDemo corrected={corrected} onChange={setCorrected} />
        </article>
      </section>
      <UseCases />
      <section id="features" className="site-width setup" aria-labelledby="setup-heading">
        <header>
          <h2 id="setup-heading" className="site-heading">Swap the agent.<br />Keep the brain.</h2>
          <p>Claude Code, Codex and Cursor connect over MCP. Your own apps use HTTP. The notes, sources and history stay yours.</p>
        </header>
        <aside>
          <pre className="font-mono text-sm">{SITE.connect}</pre>
          <footer className="flex flex-wrap items-center gap-x-6">
            <CopyButton text={SITE.connect} />
            <a href={SITE.docs}>Codex and Cursor setup</a>
            <a href={SITE.api}>API example</a>
          </footer>
        </aside>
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
      <section className="last-call" aria-labelledby="last-heading">
        <article className="site-width">
          <figure>
            <figcaption className="mb-6 text-muted-foreground">Sample refund policy</figcaption>
            <p className="poster"><CrossedOut seed={4}>30 days</CrossedOut> <b>14 days</b></p>
          </figure>
          <header>
            <h2 id="last-heading" className="site-heading">Cross it out once.</h2>
            <p>Every connected agent gets the new note on its next lookup.</p>
            <Button asChild className="h-12 gap-5 px-6 text-base font-semibold"><a href={signup}>Start free <ArrowRight aria-hidden /></a></Button>
          </header>
        </article>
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
