import { type FormEvent, useState } from "react";
import { ArrowLeft, ArrowRight, Check, Loader2 } from "lucide-react";
import { playGlint } from "@/components/bencho/sounds";
import { posthog } from "@/lib/posthog";

const LOOPS_ENDPOINT = "https://app.loops.so/api/newsletter-form/cmxiq6jm300qm0k2udvu05co1";
const RATE_LIMIT_KEY = "loops-form-timestamp";
const RATE_LIMIT_MS = 60_000;

type Status = "idle" | "loading" | "success" | "error";

type LoopsWaitlistFormProps = {
  /** Distinguishes multiple instances on the same page for accessible labels. */
  idPrefix: string;
  /** Optional custom CTA text. */
  buttonLabel?: string;
};

/**
 * Waitlist signup backed by Loops (`app.loops.so`), styled in Trove's dark
 * obsidian & emerald token system with client-side 60s rate-limit guard.
 */
export function LoopsWaitlistForm({ idPrefix, buttonLabel = "Join waitlist" }: LoopsWaitlistFormProps) {
  const [email, setEmail] = useState("");
  const [status, setStatus] = useState<Status>("idle");
  const [errorMessage, setErrorMessage] = useState("");
  const inputId = `${idPrefix}-waitlist-email`;

  const handleReset = () => {
    setStatus("idle");
    setErrorMessage("");
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = email.trim();
    if (!trimmed || status === "loading") return;

    const now = Date.now();
    try {
      const prev = window.localStorage.getItem(RATE_LIMIT_KEY);
      if (prev && Number(prev) + RATE_LIMIT_MS > now) {
        setStatus("error");
        setErrorMessage("Too many signups — please try again in a minute.");
        return;
      }
      window.localStorage.setItem(RATE_LIMIT_KEY, String(now));
    } catch {
      // Ignore storage errors in private browsing modes.
    }

    setStatus("loading");
    setErrorMessage("");

    try {
      // Trove's own endpoint first: it records the entry in Loops and pings the
      // operator to approve it. A deployment without Loops answers 404, and the
      // form posts to the Loops form endpoint directly as before.
      let res = await fetch("/v1/waitlist", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: trimmed }),
      });
      if (res.status === 404) {
        const body = `userGroup=&mailingLists=&email=${encodeURIComponent(trimmed)}`;
        res = await fetch(LOOPS_ENDPOINT, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body,
        });
      }

      if (res.ok) {
        playGlint(0.8);
        posthog.capture("waitlist_joined", { form_location: idPrefix });
        setEmail("");
        setStatus("success");
        return;
      }

      let message = res.statusText || "Something went wrong — please try again.";
      try {
        const data = (await res.json()) as { message?: string };
        if (data?.message) message = data.message;
      } catch {
        // Non-JSON response body; fall back to statusText.
      }
      try {
        window.localStorage.removeItem(RATE_LIMIT_KEY);
      } catch {
        // Ignore storage errors.
      }
      setStatus("error");
      setErrorMessage(message);
    } catch (err) {
      const isNetworkBlock = err instanceof Error && err.message === "Failed to fetch";
      if (!isNetworkBlock) {
        try {
          window.localStorage.removeItem(RATE_LIMIT_KEY);
        } catch {
          // Ignore storage errors.
        }
      }
      setStatus("error");
      setErrorMessage(
        isNetworkBlock
          ? "Too many signups — please try again in a little while."
          : err instanceof Error && err.message
            ? err.message
            : "Something went wrong — please try again.",
      );
    }
  };

  if (status === "success") {
    return (
      <div
        role="status"
        aria-live="polite"
        className="flex w-full flex-wrap items-center justify-between gap-3 rounded-[10px] border border-[var(--signal)]/40 bg-[#08130f] px-4 py-3 text-left"
      >
        <div className="flex items-center gap-2.5">
          <span className="inline-flex size-6 shrink-0 items-center justify-center rounded-full bg-[var(--signal)]/15 text-[var(--signal)]">
            <Check className="size-3.5" aria-hidden />
          </span>
          <p className="text-[14px] text-foreground">
            You’re on the waitlist. We’ll send your invite soon.
          </p>
        </div>
        <button
          type="button"
          onClick={handleReset}
          className="inline-flex items-center gap-1 font-mono text-[11.5px] text-muted-foreground transition-colors hover:text-foreground"
        >
          <ArrowLeft className="size-3" aria-hidden />
          Add another
        </button>
      </div>
    );
  }

  if (status === "error") {
    return (
      <div
        role="alert"
        className="flex w-full flex-wrap items-center justify-between gap-3 rounded-[10px] border border-[var(--ash)]/40 bg-[#14100b] px-4 py-3 text-left"
      >
        <p className="text-[13.5px] text-[var(--ash)]">{errorMessage}</p>
        <button
          type="button"
          onClick={handleReset}
          className="inline-flex shrink-0 items-center gap-1 font-mono text-[11.5px] text-foreground underline decoration-[var(--border)] underline-offset-4 transition-colors hover:decoration-current"
        >
          <ArrowLeft className="size-3" aria-hidden />
          Try again
        </button>
      </div>
    );
  }

  return (
    <form
      onSubmit={(e) => void handleSubmit(e)}
      className="flex w-full flex-col gap-1.5 rounded-[10px] border border-[var(--border)] bg-[#0d1016] p-1.5 transition-[border-color,box-shadow] focus-within:border-[var(--signal)]/70 focus-within:shadow-[0_0_0_3px_rgb(16_185_129_/_0.14)] sm:flex-row sm:items-center"
    >
      <label className="sr-only" htmlFor={inputId}>
        Email address
      </label>
      <input
        id={inputId}
        name="newsletter-form-input"
        type="email"
        required
        autoComplete="email"
        placeholder="you@company.com"
        value={email}
        disabled={status === "loading"}
        onChange={(e) => setEmail(e.target.value)}
        className="min-h-10 min-w-0 flex-1 bg-transparent px-3 text-[14.5px] text-foreground outline-none placeholder:text-muted-foreground/75 focus-visible:outline-none disabled:opacity-60"
      />
      <button
        type="submit"
        disabled={status === "loading"}
        className="group inline-flex min-h-10 shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-[7px] bg-[var(--cta-bg)] px-5 py-2 text-[14px] font-semibold text-[var(--cta-fg)] transition-[opacity,transform] hover:opacity-92 active:scale-[0.98] disabled:opacity-70"
      >
        {status === "loading" ? (
          <>
            <Loader2 className="size-4 animate-spin" aria-hidden />
            Joining…
          </>
        ) : (
          <>
            {buttonLabel}
            <ArrowRight className="size-4 transition-transform group-hover:translate-x-0.5" aria-hidden />
          </>
        )}
      </button>
    </form>
  );
}
