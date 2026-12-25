import { ArrowUpRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { SITE } from "@/content/landing";

export function Brand() {
  return (
    <a href="/" className="inline-flex items-center gap-1.5 font-display text-lg font-semibold tracking-tighter sm:gap-2 sm:text-xl">
      <svg viewBox="0 0 48 48" className="size-5 text-primary sm:size-6" fill="none" aria-hidden>
        <path stroke="currentColor" strokeWidth="16" d="M2 15h9a13 13 0 0 1 13 13v13M46 15h-9a13 13 0 0 0-13 13v13" />
        <path stroke="var(--signal-strong)" strokeWidth="6" d="M2 15h9a13 13 0 0 1 13 13v13M46 15h-9a13 13 0 0 0-13 13v13" />
      </svg>
      Trove
    </a>
  );
}

export function SiteHeader({ appUrl, page }: { appUrl: string; page: "home" | "docs" | "api" }) {
  return (
    <header className="border-b">
      <nav aria-label="Main" className="site-width flex min-h-16 items-center justify-between gap-2 text-xs sm:min-h-19 sm:justify-start sm:gap-6 sm:text-sm lg:gap-8">
        <Brand />
        <a href="/#use-cases" className="site-link hidden sm:ml-6 sm:inline">Use cases</a>
        <a href={SITE.docs} aria-current={page === "docs" ? "page" : undefined} className="site-link">Docs</a>
        <a href={SITE.api} aria-current={page === "api" ? "page" : undefined} className={page === "home" ? "site-link hidden sm:inline" : "site-link"}>API</a>
        <a href="/#pricing" className={page === "home" ? "site-link" : "site-link hidden sm:inline"}>Pricing</a>
        <a href={SITE.github} className="site-link hidden items-center gap-1 sm:inline-flex">
          GitHub <ArrowUpRight className="size-3.5" aria-hidden />
        </a>
        <a href={appUrl + "#login"} className="py-3 hover:underline sm:ml-auto">Log in</a>
        <Button asChild className="h-9 px-2.5 text-xs font-semibold sm:px-4 sm:text-sm">
          <a href={appUrl + "#signup"}>Start free</a>
        </Button>
      </nav>
    </header>
  );
}
