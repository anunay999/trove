import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import DOMPurify from "dompurify";
import { marked } from "marked";
import { ArrowUp, ChevronRight, FileText, Sparkles, Square, X } from "lucide-react";
import { ResizeHandle, type ResizableProps } from "@astryxdesign/core/Resizable";
import { Theme } from "@astryxdesign/core/theme";
import { formatWhen, typeColor } from "@/lib/viz";
import { streamGraphChat, type ChatPackAtom } from "@/lib/api";
import { gothicTheme } from "@/themes/gothic";
import {
  progressPhrase,
  useRetrievalReplay,
  usePrefersReducedMotion,
  type ChatHighlights,
  type ReplayPromotion,
} from "@/lib/graphChatState";
import { playGlint, playTick } from "@/components/bencho/sounds";
import "./chat.css";

/**
 * Ask the graph a question and watch it answer.
 *
 * The panel is a thin reader of POST /v1/graph-chat: every node it lights comes
 * from an event the server emitted while retrieval was running. Nothing here
 * schedules a walk or invents an arrival. One thing is staged, and only one:
 * the pace, through `useRetrievalReplay` (lib/graphChatState.ts). Elapsed
 * times printed beside each stage are the server's, never that clock's.
 *
 * The surface is built from Bencho blocks, restated in the dashboard's tokens:
 *  - the composer is Bencho's AI chat input: a pill that stretches into a box
 *    when you press it, with one round button that sends or stops;
 *  - the retrieval receipt is Bencho's Thinking trace: the stages arrive on a
 *    thread, the newest lit, then fold into one line that opens them again;
 *  - the answer is Bencho's Cited answer: words rise out of a blur as they
 *    stream, numbered chips pop in after the claims they back, and pointing at
 *    one washes its sentence, lifts a card naming the note, and lights the
 *    node on the canvas.
 */

export type Stage = { key: string; label: string; detail: string; elapsedMs: number };

type Finish = "ok" | "no_model" | "no_results" | "error" | "dropped";

type Notice = { code: "model_not_configured" | "no_results"; message: string };

const ARM_LABEL: Record<string, string> = {
  lexical: "Matched keywords",
  semantic: "Matched meaning",
  grep: "Matched exact text",
};
const n = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

function formatMs(ms: number): string {
  return ms < 1000 ? `${Math.max(1, Math.round(ms))} ms` : `${(ms / 1000).toFixed(1)} s`;
}

const SUGGESTIONS = [
  "What did we decide recently?",
  "What do I know about billing?",
  "Which facts have no source yet?",
  "Summarise what changed this week",
];

/* ── Retrieval trace (Bencho Thinking) ─────────────────────────────────── */

export function RetrievalTrace({
  stages,
  running,
  defaultOpen = false,
  model = null,
}: {
  stages: Stage[];
  running: boolean;
  defaultOpen?: boolean;
  model?: string | null;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const list = useRef<HTMLOListElement>(null);
  const [h, setH] = useState(0);
  useLayoutEffect(() => {
    if (list.current) setH(list.current.scrollHeight);
  }, [stages, open]);
  // While it works the trace is open; when it is done it folds to one line.
  const expanded = running || open;
  const last = stages.at(-1);
  const total = last ? formatMs(last.elapsedMs) : "";
  const pack = stages.find((stage) => stage.key === "pack");
  const packed = pack ? pack.detail.split(" · ")[0] : null;

  return (
    <div className="thk" data-thinking={running || undefined}>
      <button
        type="button"
        className="thk-title"
        onClick={() => !running && setOpen((o) => !o)}
        aria-expanded={expanded}
        disabled={running}
      >
        <span className="thk-word">
          {running ? progressPhrase(stages, model) : `Searched memory in ${total}${packed ? ` · ${packed}` : ""}`}
        </span>
        <ChevronRight className="thk-chev" size={15} strokeWidth={2} data-open={expanded || undefined} aria-hidden />
      </button>
      <div className="thk-body" style={{ height: expanded ? h : 0 }}>
        <ol ref={list} className="thk-steps">
          {stages.map((stage, i) => (
            <li key={stage.key} data-now={running && i === stages.length - 1 ? true : undefined}>
              <span className="thk-label">{stage.label}</span>
              <span className="thk-detail">{stage.detail}</span>
              <span className="thk-ms">{formatMs(stage.elapsedMs)}</span>
            </li>
          ))}
        </ol>
      </div>
    </div>
  );
}

/**
 * The receipt over the canvas on a wide viewport: the same trace, on a card,
 * because it narrates what is happening on the graph.
 */
export function RetrievalHud({ stages, running, dark }: { stages: Stage[]; running: boolean; dark: boolean }) {
  return (
    <div className={`hud ${dark ? "dark" : ""}`}>
      <RetrievalTrace stages={stages} running={running} defaultOpen />
    </div>
  );
}

/* ── Composer (Bencho AI chat input) ───────────────────────────────────── */

function Composer({
  value,
  onChange,
  onSubmit,
  running,
  onStop,
  autoFocus,
}: {
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  running: boolean;
  onStop: () => void;
  autoFocus?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const full = value.trim().length > 0;

  useEffect(() => {
    if (autoFocus) field.current?.focus({ preventScroll: true });
  }, [autoFocus]);

  // A press anywhere else folds an empty box back into the pill.
  useEffect(() => {
    if (!open) return;
    const away = (event: PointerEvent) => {
      if (box.current?.contains(event.target as Node)) return;
      if (!field.current?.value) setOpen(false);
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [open]);

  return (
    <div
      ref={box}
      className="aci-box"
      data-open={open || full || running || undefined}
      onPointerDown={() => {
        if (!open) {
          setOpen(true);
          requestAnimationFrame(() => field.current?.focus({ preventScroll: true }));
        }
      }}
    >
      <textarea
        ref={field}
        className="aci-field"
        rows={2}
        placeholder="Ask your memory anything…"
        aria-label="Ask the graph"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onFocus={() => setOpen(true)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.shiftKey) {
            event.preventDefault();
            if (full && !running) onSubmit();
          }
          if (event.key === "Escape" && !value) {
            setOpen(false);
            field.current?.blur();
          }
        }}
      />
      <span className="aci-hint" aria-hidden>
        Enter to ask · Shift+Enter for a new line
      </span>
      <button
        type="button"
        className="aci-go"
        data-full={full || running || undefined}
        aria-label={running ? "Stop" : "Ask"}
        disabled={!running && !full}
        onClick={(event) => {
          event.stopPropagation();
          if (running) onStop();
          else if (full) onSubmit();
        }}
      >
        {running ? <Square size={12} strokeWidth={0} fill="currentColor" aria-hidden /> : <ArrowUp size={16} strokeWidth={2.2} aria-hidden />}
      </button>
    </div>
  );
}

/* ── Answer with citations (Bencho Cited answer) ──────────────────────── */

type Cite = { atom: ChatPackAtom; n: number };

/**
 * The model writes `[[slug]]`. A slug the pack carried becomes a numbered
 * chip; a slug the pack never carried is left exactly as written, because
 * styling an invented citation like a real one is the one lie this feature
 * exists to avoid.
 */
function useCitations(answer: string, pack: ChatPackAtom[] | null) {
  return useMemo(() => {
    const bySlug = new Map((pack ?? []).map((atom) => [atom.slug, atom]));
    const numbers = new Map<string, number>();
    const ordered: ChatPackAtom[] = [];
    const resolve = (raw: string): Cite | null => {
      const atom = bySlug.get(raw.trim());
      if (!atom) return null;
      if (!numbers.has(atom.id)) {
        numbers.set(atom.id, numbers.size + 1);
        ordered.push(atom);
      }
      return { atom, n: numbers.get(atom.id)! };
    };
    // Walk the whole answer once so numbering is first-appearance order.
    answer.replace(/\[\[([^\]\n]{1,200})\]\]/g, (whole, raw: string) => {
      resolve(raw);
      return whole;
    });
    return { numbers, ordered, bySlug };
  }, [answer, pack]);
}

const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** The finished answer: Markdown, with chips in place of resolved citations. */
function answerHtml(answer: string, bySlug: Map<string, ChatPackAtom>, numbers: Map<string, number>): string {
  const marked_ = answer.replace(/\[\[([^\]\n]{1,200})\]\]/g, (whole, raw: string) => {
    const atom = bySlug.get(raw.trim());
    if (!atom) return whole;
    const n = numbers.get(atom.id)!;
    return `<button type="button" class="ctn-chip" data-node="${escapeHtml(atom.id)}" aria-label="Source ${n}: ${escapeHtml(atom.title)}">${n}</button>`;
  });
  const html = marked.parse(marked_, { async: false }) as string;
  return DOMPurify.sanitize(html, { ADD_ATTR: ["data-node", "type"], ADD_TAGS: ["button"] });
}

/** The streaming answer: plain words that rise out of a blur, chips that pop. */
function StreamingWords({ answer, bySlug, numbers }: { answer: string; bySlug: Map<string, ChatPackAtom>; numbers: Map<string, number> }) {
  const paragraphs = answer.split(/\n{2,}/);
  let k = 0;
  return (
    <>
      {paragraphs.map((para, pi) => {
        const parts = para.replace(/\*\*|__|`/g, "").replace(/^[-*]\s+/gm, "• ").split(/(\[\[[^\]\n]{1,200}\]\]|\s+)/);
        return (
          <p key={pi}>
            {parts.map((part) => {
              const key = k++;
              if (!part) return null;
              if (/^\s+$/.test(part)) return part.includes("\n") ? <br key={key} /> : " ";
              const m = part.match(/^\[\[([^\]\n]{1,200})\]\]$/);
              if (m) {
                const atom = bySlug.get(m[1].trim());
                if (atom) {
                  return (
                    <button key={key} type="button" className="ctn-chip" data-node={atom.id} data-in aria-label={`Source ${numbers.get(atom.id)}: ${atom.title}`}>
                      {numbers.get(atom.id)}
                    </button>
                  );
                }
              }
              return <span key={key} className="ctn-w">{part}</span>;
            })}
          </p>
        );
      })}
    </>
  );
}

function CitedAnswer({
  answer,
  pack,
  streaming,
  lastWritten,
  dark,
  onFocusNode,
  onHoverNode,
}: {
  answer: string;
  pack: ChatPackAtom[] | null;
  streaming: boolean;
  lastWritten: Map<string, string>;
  dark: boolean;
  onFocusNode: (id: string) => void;
  onHoverNode?: (id: string | null) => void;
}) {
  const { numbers, ordered, bySlug } = useCitations(answer, pack);
  const root = useRef<HTMLDivElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const [hot, setHot] = useState<{ id: string; slide: boolean } | null>(null);
  const [place, setPlace] = useState<{ x: number; y: number; below: boolean } | null>(null);
  const hideTimer = useRef(0);
  const atomById = useMemo(() => new Map((pack ?? []).map((atom) => [atom.id, atom])), [pack]);
  const html = useMemo(() => (streaming ? "" : answerHtml(answer, bySlug, numbers)), [streaming, answer, bySlug, numbers]);

  // Light the sentence a source backs by marking every chip for that node.
  useEffect(() => {
    root.current?.querySelectorAll<HTMLElement>(".ctn-chip").forEach((chip) => {
      if (hot && chip.dataset.node === hot.id) chip.setAttribute("data-on", "");
      else chip.removeAttribute("data-on");
    });
  });

  const anchor = useRef<HTMLElement | null>(null);
  const show = (chip: HTMLElement) => {
    const id = chip.dataset.node;
    if (!id || !root.current) return;
    window.clearTimeout(hideTimer.current);
    anchor.current = chip;
    setHot((current) => (current?.id === id ? current : { id, slide: current !== null }));
    onHoverNode?.(id);
  };
  // Place the card once its content is in, so its real height decides above or below.
  useLayoutEffect(() => {
    const r = root.current;
    const chip = anchor.current;
    if (!hot || !r || !chip) return;
    const rr = r.getBoundingClientRect();
    const cr = chip.getBoundingClientRect();
    const cardH = card.current?.offsetHeight ?? 96;
    const width = Math.min(260, rr.width);
    const x = Math.max(0, Math.min(rr.width - width, cr.left + cr.width / 2 - rr.left - width / 2));
    const above = cr.top - rr.top - cardH - 8;
    // Flip below when the card would rise past the top of the scrolling pane.
    const top = (r.closest(".chat-scroll") ?? r).getBoundingClientRect().top;
    const below = cr.top - cardH - 8 < top;
    setPlace({ x, y: below ? cr.bottom - rr.top + 8 : above, below });
  }, [hot]);
  const hide = () => {
    window.clearTimeout(hideTimer.current);
    hideTimer.current = window.setTimeout(() => {
      setHot(null);
      onHoverNode?.(null);
    }, 280);
  };
  useEffect(() => () => window.clearTimeout(hideTimer.current), []);

  const hotAtom = hot ? atomById.get(hot.id) : undefined;
  const written = hotAtom ? lastWritten.get(hotAtom.id) : undefined;

  return (
    <div
      ref={root}
      className="ctn"
      onPointerOver={(event) => {
        const chip = (event.target as HTMLElement).closest<HTMLElement>(".ctn-chip");
        if (chip) show(chip);
      }}
      onPointerOut={(event) => {
        const chip = (event.target as HTMLElement).closest<HTMLElement>(".ctn-chip");
        if (chip) hide();
      }}
      onFocus={(event) => {
        const chip = (event.target as HTMLElement).closest<HTMLElement>(".ctn-chip");
        if (chip) show(chip);
      }}
      onBlur={hide}
      onClick={(event) => {
        const chip = (event.target as HTMLElement).closest<HTMLElement>(".ctn-chip");
        if (chip?.dataset.node) {
          playTick(0.5);
          onFocusNode(chip.dataset.node);
        }
      }}
    >
      {streaming ? (
        <div className="ctn-a">
          <StreamingWords answer={answer} bySlug={bySlug} numbers={numbers} />
          <span className="ctn-caret" aria-hidden />
        </div>
      ) : (
        <div className="ctn-a doc-prose" dangerouslySetInnerHTML={{ __html: html }} />
      )}

      {ordered.length > 0 ? (
        <div className="ctn-pills" aria-label="Sources">
          {ordered.map((atom) => (
            <button
              key={atom.id}
              type="button"
              className="ctn-pill"
              data-on={hot?.id === atom.id || undefined}
              onPointerEnter={() => onHoverNode?.(atom.id)}
              onPointerLeave={() => onHoverNode?.(null)}
              onClick={() => {
                playTick(0.5);
                onFocusNode(atom.id);
              }}
              title={atom.title}
            >
              <span className="ctn-mark" style={{ "--k": typeColor(atom.type, dark) } as CSSProperties}>
                {numbers.get(atom.id)}
              </span>
              <span className="ctn-site">{atom.title}</span>
            </button>
          ))}
        </div>
      ) : null}

      <div
        ref={card}
        className="ctn-card"
        aria-hidden
        data-show={hot && place ? "" : undefined}
        data-slide={hot?.slide || undefined}
        data-below={place?.below || undefined}
        style={{ translate: place ? `${place.x}px ${place.y}px` : undefined }}
      >
        {hotAtom ? (
          <>
            <div className="ctn-card-head">
              <span className="ctn-dot" style={{ background: typeColor(hotAtom.type, dark) }} />
              <span>{hotAtom.type}</span>
              <span className="ctn-card-n">{numbers.get(hotAtom.id)}</span>
            </div>
            <div className="ctn-card-title">{hotAtom.title}</div>
            {hotAtom.summary ? <div className="ctn-card-snip">{hotAtom.summary}</div> : null}
            <div className="ctn-card-foot">
              {hotAtom.provenance === "citation" ? (
                <><FileText size={11} aria-hidden /> Sourced</>
              ) : (
                <><Sparkles size={11} aria-hidden /> Agent inference</>
              )}
              {written ? <span>· written {formatWhen(written)}</span> : null}
              <span>· {hotAtom.hops === 0 ? "direct hit" : `${hotAtom.hops} hop${hotAtom.hops === 1 ? "" : "s"} away`}</span>
            </div>
          </>
        ) : null}
      </div>
    </div>
  );
}

/* ── The panel ─────────────────────────────────────────────────────────── */

export function GraphChat({
  onHighlights,
  onFocusNode,
  onHoverNode,
  onPacked,
  onStages,
  onClose,
  dark,
  narrow,
  resizable,
  lastWritten,
}: {
  onHighlights: (highlights: ChatHighlights) => void;
  onFocusNode: (nodeId: string) => void;
  /** A citation or source under the pointer, so the canvas can light it. */
  onHoverNode?: (nodeId: string | null) => void;
  /** The pack landed: these are the nodes the answer was actually built from. */
  onPacked: (nodeIds: string[]) => void;
  /** The stage list, for the HUD GraphView draws over the canvas. */
  onStages: (stages: Stage[]) => void;
  onClose: () => void;
  dark: boolean;
  /**
   * When each memory in the graph was last written, keyed by node id. It comes
   * from the snapshot the canvas is already drawing, so the freshness strip
   * costs no request of its own — and a node the pack names is by definition
   * a node the canvas holds.
   */
  lastWritten: Map<string, string>;
  /**
   * True where the canvas has no corner to spare. The stage table then renders
   * in the rail instead of over the graph.
   */
  narrow: boolean;
  /** Drag state for the handle between the rail and the canvas. */
  resizable?: ResizableProps;
}) {
  const [question, setQuestion] = useState("");
  const [asked, setAsked] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [stages, setStages] = useState<Stage[]>([]);
  const [answer, setAnswer] = useState("");
  const [model, setModel] = useState<string | null>(null);
  const [pack, setPack] = useState<ChatPackAtom[] | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [finish, setFinish] = useState<Finish | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const reduced = usePrefersReducedMotion();

  const addStage = useCallback(
    (stage: Stage) =>
      setStages((current) => [...current.filter((row) => row.key !== stage.key), stage]),
    [],
  );

  const replay = useRetrievalReplay<Stage>({ onHighlights, onStage: addStage, reduced });
  const { begin, push, cancel } = replay;

  // The HUD lives outside this component, so it is told rather than asked.
  useEffect(() => onStages(stages), [stages, onStages]);
  useEffect(() => () => abortRef.current?.abort(), []);

  const reset = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    cancel();
    setAsked(null);
    setRunning(false);
    setStages([]);
    setAnswer("");
    setModel(null);
    setPack(null);
    setNotice(null);
    setFailure(null);
    setFinish(null);
    onHighlights(null);
  }, [cancel, onHighlights]);

  /**
   * Stop reading, keep what arrived. Cancelling the reader is what tells the
   * server to abandon the model call, so this is a real cancel, not a hide.
   */
  const stop = useCallback(() => {
    abortRef.current?.abort();
  }, []);

  const ask = useCallback(async () => {
    const query = question.trim();
    if (!query || running) return;

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    // Everything dims the moment the question is sent, and any replay still
    // running from the last question is dropped where it stands.
    begin();
    setAsked(query);
    setQuestion("");
    setRunning(true);
    setStages([]);
    setAnswer("");
    setModel(null);
    setPack(null);
    setNotice(null);
    setFailure(null);
    setFinish(null);

    let sawDone = false;
    let expandedWalks = 0;
    let expandedNodes = 0;
    try {
      for await (const event of streamGraphChat(query, controller.signal)) {
        switch (event.type) {
          case "start":
            break;
          case "seeds": {
            push({
              stage: {
                key: `arm:${event.arm}`,
                label: ARM_LABEL[event.arm] ?? "Searched",
                detail: n(event.nodes.length, "note"),
                elapsedMs: event.elapsedMs,
              },
              nodes: event.nodes.map(
                (node): ReplayPromotion => ({
                  id: node.id,
                  state: "seed",
                  hops: 0,
                  arm: event.arm,
                }),
              ),
            });
            break;
          }
          case "fused": {
            push({
              stage: {
                key: "fused",
                label: "Combined the matches",
                detail: n(event.nodes.length, "note"),
                elapsedMs: event.elapsedMs,
              },
              nodes: event.nodes.map(
                (node): ReplayPromotion => ({ id: node.id, state: "seed", hops: 0 }),
              ),
            });
            break;
          }
          case "expand": {
            expandedWalks += 1;
            expandedNodes += event.nodes.length;
            push({
              stage: {
                key: "expand",
                label: "Followed links",
                detail: expandedNodes ? `+${n(expandedNodes, "related note")}` : "No new notes",
                elapsedMs: event.elapsedMs,
              },
              nodes: event.nodes.map(
                (node): ReplayPromotion => ({ id: node.id, state: "expanded", hops: node.hops }),
              ),
            });
            break;
          }
          case "rank":
            push({
              stage: {
                key: "rank",
                label: event.reranked ? "Re-ranked by relevance" : "Ranked by relevance",
                detail: n(event.total, "note"),
                elapsedMs: event.elapsedMs,
              },
              nodes: [],
            });
            break;
          case "pack": {
            setPack(event.atoms);
            onPacked(event.atoms.map((atom) => atom.id));
            push({
              stage: {
                key: "pack",
                label: event.truncated ? "Picked notes, up to the budget" : "Picked the best notes",
                detail: `${n(event.atoms.length, "note")} · ${event.spentTokens.toLocaleString()} of ${event.tokenBudget.toLocaleString()} tokens`,
                elapsedMs: event.elapsedMs,
              },
              nodes: event.atoms.map(
                (atom): ReplayPromotion => ({ id: atom.id, state: "packed", hops: atom.hops }),
              ),
            });
            break;
          }
          case "answer_start":
            setModel(event.model);
            push({
              stage: {
                key: "answer",
                label: "Writing the answer",
                detail: event.model ?? "no model configured",
                elapsedMs: event.elapsedMs,
              },
              nodes: [],
            });
            break;
          case "token":
            setAnswer((current) => current + event.text);
            break;
          case "notice":
            setNotice({ code: event.code, message: event.message });
            break;
          case "error":
            setFailure(event.message);
            break;
          case "done": {
            sawDone = true;
            setFinish(event.finish);
            push({
              stage: {
                key: "done",
                label: "Done",
                detail: `Cited ${n(event.citedNodeIds.length, "note")}`,
                elapsedMs: event.elapsedMs,
              },
              nodes: event.citedNodeIds.map((id): ReplayPromotion => ({ id, state: "cited" })),
            });
            break;
          }
        }
      }
      if (!sawDone && !controller.signal.aborted) {
        // The body ended without a terminal event: a proxy timeout, a dropped
        // connection, a restarted server. Say that, rather than presenting a
        // half-answer as finished.
        setFinish("dropped");
        setFailure("The connection closed before the answer finished. What you see above is everything that arrived.");
      }
    } catch (cause) {
      if (!controller.signal.aborted) {
        setFinish("error");
        setFailure(cause instanceof Error ? cause.message : "Graph chat failed.");
      }
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        setRunning(false);
      }
    }
  }, [question, running, begin, push, onPacked]);

  const busy = running || replay.isReplaying;

  return (
    <div className={`chat ${dark ? "dark" : ""}`}>
      {resizable && !narrow ? (
        <Theme theme={gothicTheme} mode={dark ? "dark" : "light"}>
          <ResizeHandle
            direction="horizontal"
            position="overlay"
            isReversed
            isAlwaysVisible
            hasDivider
            label="Resize the chat rail"
            resizable={resizable}
          />
        </Theme>
      ) : null}

      <header className="chat-head">
        <span className="chat-orb" data-busy={busy || undefined} aria-hidden />
        <h2 className="chat-title">Ask your memory</h2>
        {asked ? (
          <button type="button" className="chat-ghost" onClick={reset}>
            New question
          </button>
        ) : null}
        <button type="button" className="chat-ghost chat-icon" aria-label="Close chat" onClick={onClose}>
          <X size={16} aria-hidden />
        </button>
      </header>

      <div className="chat-scroll">
        {!asked ? (
          <div className="chat-empty">
            <p className="chat-empty-lede">
              Ask a question in plain words. Watch retrieval light up the graph, then read an answer where every claim links back to the note behind it.
            </p>
            <div className="chat-suggest">
              {SUGGESTIONS.map((s, i) => (
                <button
                  key={s}
                  type="button"
                  className="chat-chip"
                  style={{ "--i": i } as CSSProperties}
                  onClick={() => {
                    playTick(0.5);
                    setQuestion(s);
                  }}
                >
                  {s}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="chat-turn">
            <p className="chat-q">{asked}</p>

            {stages.length > 0 && (narrow || !busy) ? (
              <RetrievalTrace key={asked} stages={stages} running={busy} model={model} />
            ) : busy && !answer ? (
              <p className="chat-wait"><span className="thk-word shimmer">{progressPhrase(stages, model)}…</span></p>
            ) : null}

            {answer ? (
              <CitedAnswer
                answer={answer}
                pack={pack}
                streaming={running}
                lastWritten={lastWritten}
                dark={dark}
                onFocusNode={onFocusNode}
                onHoverNode={onHoverNode}
              />
            ) : null}

            {model && answer ? <p className="chat-model">{model}</p> : null}

            {notice ? (
              <div className="chat-note" role="status">
                <strong>{notice.code === "model_not_configured" ? "No model configured" : "Nothing retrieved"}</strong>
                <span>{notice.message}</span>
              </div>
            ) : null}
            {failure ? (
              <div className="chat-note" data-tone="error" role="alert">
                <strong>{finish === "dropped" ? "Connection closed" : "Graph chat failed"}</strong>
                <span>{failure}</span>
              </div>
            ) : null}
            {finish === "no_results" && pack?.length === 0 ? (
              <p className="chat-muted">The graph stayed dark because retrieval returned nothing: no note matched, lexically or semantically.</p>
            ) : null}
          </div>
        )}
      </div>

      <div className="chat-compose">
        <Composer
          value={question}
          onChange={setQuestion}
          onSubmit={() => {
            playGlint(0.6);
            void ask();
          }}
          running={running}
          onStop={stop}
          autoFocus
        />
      </div>
    </div>
  );
}
