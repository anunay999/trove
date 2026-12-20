import { useEffect, useState } from "react";
import { Check, Copy } from "lucide-react";
import { SETUP_PROMPT } from "@/content/landing";
import { copyPlainText } from "@/lib/copyPlainText";

export function CopyButton({ text = SETUP_PROMPT }: { text?: string }) {
  const setup = text === SETUP_PROMPT;
  const [result, setResult] = useState<{ copied: boolean } | null>(null);

  useEffect(() => {
    if (!result?.copied) return;
    const timer = window.setTimeout(() => setResult(null), 4500);
    return () => window.clearTimeout(timer);
  }, [result]);

  return (
    <>
      <button
        type="button"
        onClick={async () => setResult({ copied: await copyPlainText(text) })}
        className={`inline-flex min-h-11 items-center gap-2 font-medium hover:text-primary ${setup ? "min-w-36 justify-start" : "justify-center"}`}
        aria-live="polite"
      >
        {result?.copied ? <Check className="size-4 text-primary" aria-hidden /> : <Copy className="size-4" aria-hidden />}
        {result?.copied ? "Copied" : setup ? "Copy setup prompt" : "Copy"}
      </button>
      {result && !result.copied && (
        <small role="status" className="text-xs text-muted-foreground">
          Copy blocked. {setup ? <a className="underline" href="/setup.txt">Open setup instructions</a> : "Select the text above."}
        </small>
      )}
    </>
  );
}
