import { useEffect, useState } from "react";
import { Grid } from "@astryxdesign/core/Grid";
import { HStack } from "@astryxdesign/core/Stack";
import { ArrowRight } from "lucide-react";
import { SiteHeader } from "@/components/landing/SiteHeader";
import { CopyButton } from "@/components/landing/CopyButton";
import { Button } from "@/components/ui/button";
import { SITE } from "@/content/landing";
import { operations, updatePolicy } from "@/content/memoryApi";

const guides = [
  { id: "trace", label: "Build with the API" },
  { id: "connect", label: "Connect a tool" },
  { id: "verify", label: "Check your first note" },
  { id: "reminders", label: "Session reminders" },
] as const;

const clients = [
  { name: "Claude Code", code: SITE.connect, help: "Run this in your project. Open /mcp in Claude Code and authenticate if prompted." },
  { name: "Codex CLI", code: "codex mcp add trove --url https://mytrove.in/mcp", help: "This adds a user-wide server. If sign-in does not start automatically, run codex mcp login trove." },
  { name: "Cursor", code: "https://mytrove.in/mcp", help: "In the MCP settings, add an HTTP server named trove with this URL. Sign in through your browser." },
] as const;

function Snippet({ text, copy = true }: { text: string; copy?: boolean }) {
  return (
    <section className="min-w-0 rounded-lg border border-input bg-card p-4">
      <pre className="font-mono text-xs leading-relaxed whitespace-pre-wrap wrap-anywhere sm:text-sm">{text}</pre>
      {copy && <footer className="flex flex-wrap items-center justify-end gap-3 text-sm"><CopyButton key={text} text={text} /></footer>}
    </section>
  );
}

function Quickstart({ section }: { section: string }) {
  const [client, setClient] = useState<(typeof clients)[number]>(clients[0]);
  switch (section) {
    case "connect": return (
      <>
        <h1>Connect a coding tool</h1>
        <p>Paste the prompt into your assistant. It checks for an existing connection, helps you sign in and verifies a private test note.</p>
        <HStack gap={3} align="center" wrap="wrap"><CopyButton /></HStack>
        <h2>Prefer to connect manually?</h2>
        <nav aria-label="Coding tool" className="flex flex-wrap gap-1">
          {clients.map((item) => (
            <button type="button" key={item.name} aria-pressed={item === client} onClick={() => setClient(item)}
              className="rounded-md px-2 py-2 text-sm font-medium aria-pressed:bg-muted aria-pressed:text-primary sm:px-3">
              {item.name}
            </button>
          ))}
        </nav>
        <p>{client.help}</p>
        <Snippet text={client.code} />
        <a href="#verify">Check your first note &rarr;</a>
      </>
    );
    case "verify": return (
      <>
        <h1>Check your first note</h1>
        <p>Use a private test space. Save an invented name in the first chat and ask for it in a fresh one.</p>
        <Snippet text="In my private Trove space, save a fictional project codename in a uniquely named test note that expires in 24 hours. Give me the name and the note slug." />
        <h2>In a new chat</h2>
        <p>Replace &lt;slug&gt; with the first chat's identifier. Check that the name matches.</p>
        <Snippet text="Use Trove to read the note with slug <slug>. What was the project codename? Show me the note." />
        <a href="#reminders">Session reminders &rarr;</a>
      </>
    );
    case "reminders": return (
      <>
        <h1>Session reminders</h1>
        <p>The optional Claude Code SessionStart hook prints a reminder. The hook itself makes no network requests. If the assistant looks something up, it sends the query to Trove.</p>
        <Snippet text="Before acting on a prior project decision, check it in Trove and show me the source. Flag conflicting versions." />
        <p>Review the <a href="/setup.txt">project-local hook and removal steps</a> before enabling it. In other clients use a private project rule if supported. Leave automatic capture off.</p>
      </>
    );
    default: return (
      <>
        <h1>Trace a policy change</h1>
        <p>Your support agent quoted a 30-day refund window. The terms now say 14 days. Check the policy your app retrieved at the time.</p>
        <Button asChild className="h-11 gap-3 px-4"><a href="/api/#ingest">Start the API example <ArrowRight aria-hidden /></a></Button>
        <h2>1. Save the original terms</h2>
        <p>Use a key for an empty test space on your server. Ingest the original terms, then save the 30-day window with the exact quote.</p>
        <h2>2. Keep the receipt ID</h2>
        <p>Recall the refund policy. Log the returned <code>receiptId</code> with the request. A receipt identifies retrieved notes. It cannot tell you what the model used.</p>
        <h2>3. Check what changed</h2>
        <p>Ingest the updated terms and edit the same note. Inspect <code>revisedSince</code> on the earlier receipt, then read the note at the receipt time to recover its original summary.</p>
        <a href="/api/#receipts">Inspect the example receipt &rarr;</a>
      </>
    );
  }
}

function ApiReference({ section }: { section: string }) {
  const operation = operations.find((item) => item.id === section) ?? operations[0];
  const next = operations[operations.indexOf(operation) + 1];
  return (
    <>
      <h1>{operation.heading}</h1>
      <p>{operation.note}</p>
      <p className="rounded-md border px-4 py-3 font-mono text-sm">
        <strong className="text-primary">{section === "receipts" ? "GET" : "POST"}</strong>{" "}
        {section === "receipts" ? "/v1/receipts/{id}" : "/v1/" + operation.id}
      </p>
      <p className="text-sm">Set <code>TROVE_API_KEY</code> on your server using a <a href="https://app.mytrove.in/keys">test space key</a>. These commands target hosted Trove. Running them can write data.</p>
      <Grid columns={{ minWidth: 315, max: 2 }} gap={5}>
        <section className="min-w-0 space-y-3">
          <h2>Request &middot; cURL</h2>
          <Snippet text={operation.command} />
        </section>
        <section className="min-w-0 space-y-3">
          <h2>Response &middot; {operation.status}</h2>
          <Snippet text={JSON.stringify(operation.response, null, 2)} copy={false} />
        </section>
      </Grid>
      <p className="text-sm">Example response with shortened IDs. Use the full values returned by your server.</p>
      {(section === "recall" || section === "receipts") && (
        <details className="space-y-3 border-y py-4">
          <summary className="cursor-pointer font-medium">Apply the 14-day update</summary>
          <p>Save the original receipt ID first. These two requests store the new terms and edit the note with the same title in your test space.</p>
          <Snippet text={updatePolicy} />
        </details>
      )}
      {next ? <a href={"#" + next.id}>Next &middot; {next.heading} &rarr;</a> : <a href="/docs/">Back to the guide &rarr;</a>}
    </>
  );
}

export function GuidePage({ api }: { api: boolean }) {
  const items = api ? operations : guides;
  const [hash, setHash] = useState(window.location.hash.slice(1));
  const active = items.find((item) => item.id === hash) ?? items[0];
  useEffect(() => {
    function navigate() {
      setHash(window.location.hash.slice(1));
      window.scrollTo({ top: 0, behavior: "instant" });
    }
    window.addEventListener("hashchange", navigate);
    return () => window.removeEventListener("hashchange", navigate);
  }, []);
  return (
    <>
      <SiteHeader appUrl="https://app.mytrove.in/" page={api ? "api" : "docs"} />
      <section className="site-width flex flex-col gap-7 py-8 md:flex-row md:gap-12 md:py-14">
        <nav className="flex flex-wrap items-start gap-1 text-sm md:w-48 md:shrink-0 md:flex-col md:items-stretch" aria-label={api ? "API operations" : "Guides"}>
          <strong className="hidden p-2 md:block">{api ? "Memory API" : "Getting started"}</strong>
          {items.map((item) => (
            <a key={item.id} href={"#" + item.id} aria-current={item.id === active.id ? "page" : undefined}
              className="rounded-md p-2 hover:underline aria-[current=page]:bg-muted aria-[current=page]:font-medium aria-[current=page]:text-primary">
              {item.label}
            </a>
          ))}
          <a className="p-2 text-muted-foreground hover:underline" href={SITE.github + "/blob/main/docs/" + (api ? "agent-api.md" : "deployment.md")}>
            {api ? "Full reference" : "Self-hosting"} &#8599;
          </a>
        </nav>
        <article key={active.id} className="guide-copy min-w-0 flex-1 space-y-5">
          <p className="font-mono text-sm text-primary">{api ? "API reference" : "Quickstart"}</p>
          {api ? <ApiReference section={active.id} /> : <Quickstart section={active.id} />}
        </article>
      </section>
    </>
  );
}
