import { useEffect } from "react";
import { ArrowRight, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Brain } from "@/components/landing/Brain";
import { CopyButton } from "@/components/landing/CopyButton";
import { Pricing } from "@/components/landing/Pricing";
import { UseCases } from "@/components/landing/UseCases";
import { Brand, SiteHeader } from "@/components/landing/SiteHeader";
import { FAQ, SITE } from "@/content/landing";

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
    <main className="landing-shell press antialiased">
      <SiteHeader appUrl={appUrl} page="home" />
      <section className="site-hero" aria-labelledby="hero-title">
        <article className="site-width">
          <header>
            <h1 id="hero-title">
              {SITE.tagline[0]} <em className="block text-primary not-italic">{SITE.tagline[1]}</em>
            </h1>
            <p>{SITE.lead}</p>
            <Button asChild className="h-12 gap-5 px-6 text-base font-semibold">
              <a href={signup}>Start free <ArrowRight aria-hidden /></a>
            </Button>
          </header>
          <Brain />
        </article>
      </section>
      <UseCases />
      <section id="features" className="site-width setup" aria-labelledby="setup-heading">
        <h2 id="setup-heading">Swap the agent.<br />Keep the brain.</h2>
        <aside>
          <pre className="font-mono text-sm">{SITE.connect}</pre>
          <footer className="mt-2 flex flex-wrap items-center gap-x-6 text-sm">
            <CopyButton text={SITE.connect} />
            <a href={SITE.docs}>Codex, Cursor and more</a>
          </footer>
        </aside>
      </section>
      <Pricing signup={signup} />
      <section id="faq" className="site-width grid gap-8 pt-16 sm:pt-28 lg:grid-cols-2" aria-labelledby="faq-heading">
        <h2 id="faq-heading">Questions</h2>
        <article className="border-t">
          {FAQ.map(({ q, a }) => (
            <details key={q} name="questions" className="group border-b">
              <summary className="flex cursor-pointer list-none items-center justify-between gap-4 py-5 text-lg font-medium tracking-tight">
                {q} <Plus aria-hidden className="size-4 shrink-0 group-open:rotate-45" />
              </summary>
              <p className="max-w-prose pb-6 text-pretty text-muted-foreground">{a}</p>
            </details>
          ))}
        </article>
      </section>
      <section className="last-call" aria-labelledby="last-heading">
        <article className="site-width">
          <h2 id="last-heading">Give your next agent<br />a head start.</h2>
          <Button asChild className="h-14 gap-5 bg-black px-7 text-lg font-semibold text-white hover:bg-(--deep)">
            <a href={signup}>Start free <ArrowRight aria-hidden /></a>
          </Button>
        </article>
      </section>
      <footer className="site-width flex flex-wrap items-center justify-between gap-6 py-10">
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
