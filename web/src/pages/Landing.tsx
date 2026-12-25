import { useEffect, useState } from "react";
import { Grid } from "@astryxdesign/core/Grid";
import { ArrowRight, ArrowUpRight, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { CopyButton } from "@/components/landing/CopyButton";
import { CorrectionDemo } from "@/components/landing/CorrectionDemo";
import { Pricing } from "@/components/landing/Pricing";
import { UseCases } from "@/components/landing/UseCases";
import { Brand, SiteHeader } from "@/components/landing/SiteHeader";
import { FAQ, SITE } from "@/content/landing";

// Fine lines like the security printing on a banknote.
function Engraving() {
  return (
    <svg className="engraving" viewBox="0 0 1200 760" preserveAspectRatio="none" fill="none" aria-hidden>
      {Array.from({ length: 70 }, (_, i) => (
        <path key={i} d={`M${-200 + i * 4} 940 C ${170 + i * 2} ${410 - i * 5}, ${670 - i * 4} ${1050 - i * 6}, ${700 - i * 3} 425 C ${730 - i * 2} ${130 - i * 3}, 970 ${330 + i * 4}, 1400 ${-300 + i * 7}`}
          stroke="currentColor" strokeWidth={i % 9 === 1 ? 1.6 : 0.8} />
      ))}
    </svg>
  );
}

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
          <Engraving />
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
                Talk to us <ArrowUpRight className="size-4" aria-hidden />
              </a>
            </nav>
          </header>
          <CorrectionDemo corrected={corrected} onChange={setCorrected} />
        </article>
      </section>
      <UseCases key={String(corrected)} corrected={corrected} />
      <section id="features" className="site-width setup">
        <header>
          <h2 className="site-heading">Connect your agents.</h2>
          <p>Claude Code, Codex, Cursor and your own apps can read and write the same notes over MCP or HTTP.</p>
        </header>
        <aside className="flex flex-wrap items-center gap-x-6 text-sm">
          <CopyButton />
          <a href={SITE.api} className="inline-flex items-center gap-2 text-primary hover:underline">
            Try the API example <ArrowUpRight aria-hidden className="size-4" />
          </a>
        </aside>
      </section>
      <Pricing signup={signup} artwork={<Engraving />} />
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
      <section className="last-call" aria-label="Get started">
        <article className="site-width flex flex-wrap items-center justify-between gap-6">
          <h2 className="site-heading">Give your agents a company brain.</h2>
          <a href={signup} className="ink-button px-6">Start free <ArrowRight size={18} aria-hidden /></a>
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
