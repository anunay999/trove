import { useEffect, useState } from "react";

export function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [state, setState] = useState<"idle" | "done" | "failed">("idle");

  useEffect(() => {
    if (state === "idle") return;
    const timer = window.setTimeout(() => setState("idle"), 2500);
    return () => window.clearTimeout(timer);
  }, [state]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setState("done");
    } catch {
      setState("failed");
    }
  }

  return (
    <button
      type="button"
      onClick={() => void copy()}
      disabled={!text}
      aria-live="polite"
      className="min-h-8 shrink-0 rounded-md border px-3 text-xs text-muted-foreground transition-colors hover:text-foreground disabled:opacity-50"
    >
      {state === "done" ? "Copied" : state === "failed" ? "Copy failed. Retry" : label}
    </button>
  );
}

/** Only put the real command in the DOM after an explicit reveal. */
export function CodeBlock({ label, code, maskedCode, copyLabel }: {
  label: string;
  code: string;
  maskedCode?: string;
  copyLabel: string;
}) {
  const [revealed, setRevealed] = useState(false);

  useEffect(() => {
    if (!revealed) return;
    const hide = () => setRevealed(false);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") hide();
    };
    const timer = window.setTimeout(hide, 30_000);
    document.addEventListener("visibilitychange", hide);
    window.addEventListener("keydown", onKey);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", hide);
      window.removeEventListener("keydown", onKey);
    };
  }, [revealed]);

  return (
    <section aria-label={label} className="min-w-0 overflow-hidden rounded-lg border bg-card">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b px-3 py-2">
        <small className="break-all font-mono text-xs text-muted-foreground">{label}</small>
        <section aria-label="Snippet actions" className="flex flex-wrap items-center gap-2">
          {maskedCode !== undefined && (
            <button
              type="button"
              onClick={() => setRevealed(!revealed)}
              className="min-h-8 rounded-md border px-3 text-xs hover:bg-secondary"
            >
              {revealed ? "Hide key" : "Reveal key"}
            </button>
          )}
          <CopyButton text={code} label={copyLabel} />
        </section>
      </header>
      <pre className="ph-no-capture max-h-96 overflow-auto whitespace-pre-wrap wrap-anywhere px-4 py-3 font-mono text-xs leading-relaxed">
        {revealed ? code : maskedCode ?? code}
      </pre>
    </section>
  );
}
