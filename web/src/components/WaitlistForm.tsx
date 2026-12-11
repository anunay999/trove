import { useState } from "react";
import { rippleHero } from "@/components/landing/ripple";

type WaitlistFormProps = {
  onJoin: (email?: string) => void;
  /** Distinguishes the hero and footer instances, which are on the page together. */
  idPrefix: string;
};

/**
 * Email and action in one bar.
 *
 * The visible "Work email" label is redundant next to the placeholder, so it is
 * kept for screen readers only rather than shown twice.
 */
export function WaitlistForm({ onJoin, idPrefix }: WaitlistFormProps) {
  const [email, setEmail] = useState("");
  const id = `${idPrefix}-email`;

  return (
    <form
      className="flex w-full flex-col gap-1.5 rounded-[10px] border border-[var(--input)] bg-[var(--card)] p-1.5 shadow-[0_10px_28px_-22px_var(--ice-deep)] transition-[border-color,box-shadow] focus-within:border-[var(--glacier)] focus-within:shadow-[0_0_0_3px_color-mix(in_srgb,var(--glacier)_18%,transparent)] sm:flex-row sm:items-center"
      onSubmit={(event) => {
        event.preventDefault();
        rippleHero(1.2);
        onJoin(email.trim() || undefined);
      }}
    >
      <label className="sr-only" htmlFor={id}>
        Work email
      </label>
      <input
        id={id}
        type="email"
        value={email}
        onChange={(event) => {
          setEmail(event.target.value);
          rippleHero(0.35);
        }}
        placeholder="you@company.com"
        autoComplete="email"
        className="h-11 min-w-0 flex-1 bg-transparent px-3 text-[15px] text-foreground outline-none placeholder:text-muted-foreground/80 focus-visible:outline-none"
      />
      <button
        type="submit"
        className="group inline-flex h-11 shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-[7px] bg-[var(--cta-bg)] px-5 text-[14px] font-medium text-[var(--cta-fg)] transition-[opacity,transform] hover:opacity-90 active:scale-[0.98]"
      >
        Get early access
        <span aria-hidden className="size-1.5 rounded-full bg-[var(--cta-fg)] opacity-70 transition-transform group-hover:scale-150" />
      </button>
    </form>
  );
}
