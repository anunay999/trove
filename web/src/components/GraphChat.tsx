import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type Dispatch,
  type SetStateAction,
} from "react";
import DOMPurify from "dompurify";
import { marked } from "marked";
import { ArrowUp, ChevronRight, ExternalLink, FileText, SlidersHorizontal, Sparkles, Square, X } from "lucide-react";
import { ResizeHandle, type ResizableProps } from "@astryxdesign/core/Resizable";
import { Theme } from "@astryxdesign/core/theme";
import { formatWhen, typeColor } from "@/lib/viz";
import {
  formatMetadataFilterSummary,
  parseMetadataFilterInput,
} from "@/lib/metadataFilter";
import {
  PlanLimitClientError,
  notifyBillingUpdated,
  streamGraphChat,
  type ChatPackAtom,
  type GraphChatHistoryMessage,
  type PlanLimitPayload,
  type SourceSummary,
} from "@/lib/api";
import { gothicTheme } from "@/themes/gothic";
import { posthog } from "@/lib/posthog";
import {
  CHAT_STATE_RANK,
  progressPhrase,
  useRetrievalReplay,
  usePrefersReducedMotion,
  type ChatHighlight,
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

type Finish = "ok" | "no_model" | "no_results" | "error" | "dropped" | "stopped";

type Notice = { code: "model_not_configured" | "no_results"; message: string };

export type ChatCitation = {
  nodeId: string | null;
  sourceId: string | null;
  textUnitId: string | null;
};

export type ChatTurn = {
  id: string;
  query: string;
  stages: Stage[];
  pack: ChatPackAtom[] | null;
  answer: string;
  citations: ChatCitation[];
  citedNodeIds: string[];
  sources?: Record<string, SourceSummary>;
  highlights: Map<string, ChatHighlight> | null;
  finish: Finish | null;
  notice: Notice | null;
  error: string | null;
  limitError?: PlanLimitPayload | null;
  model: string | null;
  running: boolean;
};

const EMPTY_STAGES: Stage[] = [];
const MAX_HISTORY_MESSAGES = 20;
const MAX_HISTORY_CONTENT_CHARS = 4000;

function promoteHighlight(map: Map<string, ChatHighlight>, node: ReplayPromotion): void {
  const current = map.get(node.id);
  if (current && CHAT_STATE_RANK[current.state] >= CHAT_STATE_RANK[node.state]) return;
  map.set(node.id, {
    state: node.state,
    hops: node.hops ?? current?.hops ?? 0,
    ...(node.arm ?? current?.arm ? { arm: node.arm ?? current?.arm } : {}),
    at: 0,
  });
}

function buildHistoryFromTurns(turns: readonly ChatTurn[]): GraphChatHistoryMessage[] {
  const history: GraphChatHistoryMessage[] = [];
  for (const turn of turns) {
    if (turn.running) continue;
    const query = turn.query.trim();
    if (!query) continue;
    const answer = turn.answer.trim();
    if (answer.length > 0) {
      history.push({ role: "user", content: query.slice(0, MAX_HISTORY_CONTENT_CHARS) });
      history.push({ role: "assistant", content: answer.slice(0, MAX_HISTORY_CONTENT_CHARS) });
    } else if (turn.pack && turn.pack.length > 0) {
      // Even without an answering model, keeping the prior question gives
      // follow-up contextual retrieval the topic of the thread.
      history.push({ role: "user", content: query.slice(0, MAX_HISTORY_CONTENT_CHARS) });
    }
  }
  return history.slice(-MAX_HISTORY_MESSAGES);
}

let turnSequence = 0;
function nextTurnId(): string {
  turnSequence += 1;
  return `turn-${Date.now()}-${turnSequence}`;
}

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
  onToggle,
}: {
  stages: Stage[];
  running: boolean;
  defaultOpen?: boolean;
  model?: string | null;
  onToggle?: (open: boolean) => void;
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
        onClick={() => {
          if (running) return;
          const next = !open;
          setOpen(next);
          onToggle?.(next);
        }}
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
  placeholder = "Ask your memory anything…",
}: {
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  running: boolean;
  onStop: () => void;
  autoFocus?: boolean;
  placeholder?: string;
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
        placeholder={placeholder}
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

function isHttpUrl(uri: string | null | undefined): uri is string {
  if (!uri) return false;
  try {
    const parsed = new URL(uri);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function sourceBadgeLabel(source: SourceSummary): string {
  const filename =
    typeof source.metadata?.filename === "string" ? source.metadata.filename.trim() : "";
  return filename || source.title;
}

function sourceBadgeTooltip(source: SourceSummary): string {
  const filename =
    typeof source.metadata?.filename === "string" ? source.metadata.filename.trim() : "";
  const parts = [source.title];
  if (filename && filename !== source.title) parts.push(filename);
  if (source.uri) parts.push(source.uri);
  return parts.join(" · ");
}

function resolveTurnSources(
  citations: ChatCitation[],
  citedNodeIds: string[],
  sources: Record<string, SourceSummary> | undefined,
): SourceSummary[] {
  if (!sources) return [];
  const pickFrom = (list: ChatCitation[]): SourceSummary[] => {
    const seen = new Set<string>();
    const out: SourceSummary[] = [];
    for (const citation of list) {
      if (!citation.sourceId || seen.has(citation.sourceId)) continue;
      const summary = sources[citation.sourceId];
      if (!summary) continue;
      seen.add(citation.sourceId);
      out.push(summary);
    }
    return out;
  };

  if (citedNodeIds.length > 0) {
    const citedSet = new Set(citedNodeIds);
    const citedSources = pickFrom(
      citations.filter((citation) => citation.nodeId !== null && citedSet.has(citation.nodeId)),
    );
    if (citedSources.length > 0) return citedSources;
  }
  const citationSources = pickFrom(citations);
  if (citationSources.length > 0) return citationSources;
  return Object.values(sources);
}

function CitedAnswer({
  answer,
  pack,
  citations,
  citedNodeIds,
  sources,
  streaming,
  lastWritten,
  dark,
  onFocusNode,
  onHoverNode,
}: {
  answer: string;
  pack: ChatPackAtom[] | null;
  citations?: ChatCitation[];
  citedNodeIds?: string[];
  sources?: Record<string, SourceSummary>;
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
  const resolvedSources = useMemo(
    () => resolveTurnSources(citations ?? [], citedNodeIds ?? [], sources),
    [citations, citedNodeIds, sources],
  );
  const sourceByNodeId = useMemo(() => {
    const map = new Map<string, SourceSummary>();
    if (!sources || !citations) return map;
    for (const citation of citations) {
      if (!citation.nodeId || !citation.sourceId || map.has(citation.nodeId)) continue;
      const summary = sources[citation.sourceId];
      if (summary) map.set(citation.nodeId, summary);
    }
    return map;
  }, [citations, sources]);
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
  const hotSource = hotAtom ? sourceByNodeId.get(hotAtom.id) : undefined;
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

      {ordered.length > 0 || resolvedSources.length > 0 ? (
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
          {resolvedSources.map((source) =>
            isHttpUrl(source.uri) ? (
              <a
                key={`source:${source.id}`}
                href={source.uri}
                target="_blank"
                rel="noopener noreferrer"
                className="ctn-pill pl-2.5 no-underline"
                title={sourceBadgeTooltip(source)}
              >
                <FileText size={11} className="shrink-0 opacity-70" aria-hidden />
                <span className="ctn-site">{sourceBadgeLabel(source)}</span>
                <ExternalLink size={10} className="shrink-0 opacity-60" aria-hidden />
              </a>
            ) : (
              <span
                key={`source:${source.id}`}
                className="ctn-pill cursor-default pl-2.5"
                title={sourceBadgeTooltip(source)}
              >
                <FileText size={11} className="shrink-0 opacity-70" aria-hidden />
                <span className="ctn-site">{sourceBadgeLabel(source)}</span>
              </span>
            ),
          )}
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
              {hotAtom.provenance === "citation" || hotSource ? (
                <><FileText size={11} aria-hidden /> {hotSource ? sourceBadgeLabel(hotSource) : "Sourced"}</>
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

function formatLimitReset(iso: string): string {
  return new Date(iso).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}

function PlanLimitCard({
  limitError,
  onNavigateUsage,
}: {
  limitError: PlanLimitPayload;
  onNavigateUsage?: (hash?: string) => void;
}) {
  const { metric, used, limit, resetsAt } = limitError;
  const heading =
    metric === "chats"
      ? "Monthly graph-chat limit reached"
      : metric === "recalls"
        ? "Monthly recall limit reached"
        : metric === "import_bytes"
          ? "Import space full"
          : "Note limit reached";
  const reassurance =
    metric === "chats"
      ? "Direct recall, search, and reading your notes still work."
      : metric === "recalls"
        ? "Direct reads, search, and exports still work."
        : metric === "import_bytes"
          ? "Existing sources stay readable — remove large imports to free space."
          : "Reading and search still work — retire old notes to keep saving.";
  const meta =
    limit > 0
      ? `${used.toLocaleString("en-US")} / ${limit.toLocaleString("en-US")} used${resetsAt ? ` · resets ${formatLimitReset(resetsAt)} UTC` : ""}`
      : resetsAt
        ? `Resets ${formatLimitReset(resetsAt)} UTC`
        : null;

  const go = (hash = "") => {
    if (onNavigateUsage) onNavigateUsage(hash);
    else window.location.assign(`/usage${hash}`);
  };

  return (
    <div className="chat-note chat-limit" role="status">
      <div className="chat-limit-head">
        <span className="chat-limit-dot" aria-hidden />
        <strong>{heading}</strong>
      </div>
      {meta ? <p className="chat-limit-meta">{meta}</p> : null}
      <span>{reassurance}</span>
      <div className="chat-limit-actions">
        <button type="button" className="chat-limit-cta" onClick={() => go()}>
          Upgrade to Pro
        </button>
        <button type="button" className="chat-limit-secondary" onClick={() => go("#cleanup")}>
          Clean up space
        </button>
      </div>
    </div>
  );
}

/* ── The panel ─────────────────────────────────────────────────────────── */

export function GraphChat({
  onHighlights,
  onFocusNode,
  onHoverNode,
  onNodesSeen,
  onPacked,
  onStages,
  onClose,
  onNavigateUsage,
  dark,
  narrow,
  resizable,
  lastWritten,
  turns: controlledTurns,
  onTurnsChange,
  metadataFilter,
  metadataFilterInput,
  onMetadataFilterInputChange,
}: {
  onHighlights: (highlights: ChatHighlights) => void;
  onFocusNode: (nodeId: string) => void;
  /** A citation or source under the pointer, so the canvas can light it. */
  onHoverNode?: (nodeId: string | null) => void;
  /** Fired immediately when SSE events carry node ids so missing nodes can be injected before replay lights them. */
  onNodesSeen?: (nodeIds: string[]) => void;
  /** The pack landed: these are the nodes the answer was actually built from. */
  onPacked: (nodeIds: string[]) => void;
  /** The stage list, for the HUD GraphView draws over the canvas. */
  onStages: (stages: Stage[]) => void;
  onClose: () => void;
  /** Navigate to Settings → Usage & billing (optionally to `#cleanup`). */
  onNavigateUsage?: (hash?: string) => void;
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
  /** Optional lifted thread state so closing and reopening preserves the conversation. */
  turns?: ChatTurn[];
  onTurnsChange?: Dispatch<SetStateAction<ChatTurn[]>>;
  /** Optional active metadata filter forwarded to POST /v1/graph-chat. */
  metadataFilter?: Record<string, unknown> | null;
  /** Optional raw metadata filter input string synced with GraphView. */
  metadataFilterInput?: string;
  /** Optional callback to update the raw metadata filter string from inside Graph Chat. */
  onMetadataFilterInputChange?: (value: string) => void;
}) {
  const [internalTurns, setInternalTurns] = useState<ChatTurn[]>([]);
  const turns = controlledTurns ?? internalTurns;
  const setTurns = onTurnsChange ?? setInternalTurns;
  const [question, setQuestion] = useState("");
  const [activeTurnId, setActiveTurnId] = useState<string | null>(null);
  const isControlledFilter = onMetadataFilterInputChange !== undefined;
  const [localFilterInput, setLocalFilterInput] = useState("");
  const [localClearedProp, setLocalClearedProp] = useState(false);
  const [filterOpen, setFilterOpen] = useState(false);
  const rawFilterInput = isControlledFilter ? (metadataFilterInput ?? "") : localFilterInput;
  const parsedFilter = useMemo(() => parseMetadataFilterInput(rawFilterInput), [rawFilterInput]);
  const activeMetadataFilter = useMemo<Record<string, unknown> | null>(() => {
    if (isControlledFilter) {
      if (rawFilterInput.trim().length > 0) return parsedFilter.filter;
      return metadataFilter ?? null;
    }
    if (rawFilterInput.trim().length > 0) return parsedFilter.filter;
    return localClearedProp ? null : (metadataFilter ?? null);
  }, [isControlledFilter, rawFilterInput, parsedFilter.filter, metadataFilter, localClearedProp]);
  const activeFilterSummary = useMemo(
    () => formatMetadataFilterSummary(activeMetadataFilter),
    [activeMetadataFilter],
  );
  const updateFilterInput = useCallback(
    (next: string) => {
      if (onMetadataFilterInputChange) {
        onMetadataFilterInputChange(next);
      } else {
        setLocalFilterInput(next);
        setLocalClearedProp(next.trim().length === 0);
      }
    },
    [onMetadataFilterInputChange],
  );
  const clearFilter = useCallback(() => {
    if (onMetadataFilterInputChange) {
      onMetadataFilterInputChange("");
    } else {
      setLocalFilterInput("");
      setLocalClearedProp(true);
    }
    setFilterOpen(false);
  }, [onMetadataFilterInputChange]);
  const abortRef = useRef<AbortController | null>(null);
  const runningTurnIdRef = useRef<string | null>(null);
  const replayTurnIdRef = useRef<string | null>(null);
  const turnsRef = useRef<ChatTurn[]>(turns);
  const setTurnsRef = useRef(setTurns);
  const onNodesSeenRef = useRef(onNodesSeen);
  useLayoutEffect(() => {
    turnsRef.current = turns;
    setTurnsRef.current = setTurns;
    onNodesSeenRef.current = onNodesSeen;
  }, [turns, setTurns, onNodesSeen]);
  const reportNodesSeen = useCallback((ids: Iterable<string>) => {
    const unique: string[] = [];
    const seen = new Set<string>();
    for (const id of ids) {
      if (!id || seen.has(id)) continue;
      seen.add(id);
      unique.push(id);
    }
    if (unique.length > 0) onNodesSeenRef.current?.(unique);
  }, []);
  const scrollRef = useRef<HTMLDivElement>(null);
  const prevTurnCountRef = useRef(turns.length);
  const reduced = usePrefersReducedMotion();

  const running = turns.some((turn) => turn.running);

  const updateTurn = useCallback(
    (turnId: string, updater: (turn: ChatTurn) => ChatTurn) => {
      setTurnsRef.current((current) =>
        current.map((turn) => (turn.id === turnId ? updater(turn) : turn)),
      );
    },
    [],
  );

  const addStage = useCallback(
    (stage: Stage) => {
      const turnId = replayTurnIdRef.current;
      if (!turnId) return;
      updateTurn(turnId, (turn) => ({
        ...turn,
        stages: [...turn.stages.filter((row) => row.key !== stage.key), stage],
      }));
    },
    [updateTurn],
  );

  const replay = useRetrievalReplay<Stage>({ onHighlights, onStage: addStage, reduced });
  const { begin, push, cancel } = replay;

  const activeTurn = useMemo(
    () => (activeTurnId ? turns.find((turn) => turn.id === activeTurnId) ?? null : null),
    [turns, activeTurnId],
  );

  // The HUD lives outside this component, so it tracks whichever turn is driving the graph.
  const activeStages = activeTurn?.stages ?? EMPTY_STAGES;
  useEffect(() => onStages(activeStages), [activeStages, onStages]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
      const inFlightId = runningTurnIdRef.current;
      runningTurnIdRef.current = null;
      if (inFlightId) {
        setTurnsRef.current((current) =>
          current.map((turn) =>
            turn.id === inFlightId && turn.running
              ? { ...turn, running: false, finish: turn.finish ?? "stopped" }
              : turn,
          ),
        );
      }
    };
  }, []);

  // Scroll to the latest turn on mount when reopening an existing thread,
  // scroll smoothly when a new turn is appended, and follow streaming tokens
  // only if the reader is already near the bottom.
  const latestTurn = turns.at(-1);
  const latestAnswerLen = latestTurn?.answer.length ?? 0;
  useEffect(() => {
    const el = scrollRef.current;
    if (el && turnsRef.current.length > 0) {
      el.scrollTop = el.scrollHeight;
    }
  }, []);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (turns.length > prevTurnCountRef.current) {
      el.scrollTo({ top: el.scrollHeight, behavior: reduced ? "auto" : "smooth" });
    }
    prevTurnCountRef.current = turns.length;
  }, [turns.length, reduced]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !running) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (distanceFromBottom < 96) {
      el.scrollTo({ top: el.scrollHeight, behavior: "auto" });
    }
  }, [latestAnswerLen, running]);

  const busy = running || replay.isReplaying;

  const inspectTurn = useCallback(
    (turn: ChatTurn) => {
      if (busy || turn.running) return;
      setActiveTurnId(turn.id);
      if (turn.highlights && turn.highlights.size > 0) {
        reportNodesSeen(turn.highlights.keys());
      }
      onHighlights(turn.highlights ? new Map(turn.highlights) : null);
    },
    [busy, onHighlights, reportNodesSeen],
  );

  const reset = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    runningTurnIdRef.current = null;
    replayTurnIdRef.current = null;
    cancel();
    setTurns([]);
    setActiveTurnId(null);
    onHighlights(null);
    onStages(EMPTY_STAGES);
  }, [cancel, onHighlights, onStages, setTurns]);

  /**
   * Stop reading, keep what arrived. Cancelling the reader is what tells the
   * server to abandon the model call, so this is a real cancel, not a hide.
   */
  const stop = useCallback(() => {
    const inFlightId = runningTurnIdRef.current;
    abortRef.current?.abort();
    if (inFlightId) {
      updateTurn(inFlightId, (turn) =>
        turn.running ? { ...turn, running: false, finish: turn.finish ?? "stopped" } : turn,
      );
    }
  }, [updateTurn]);

  const ask = useCallback(async () => {
    const query = question.trim();
    if (!query || running) return;

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    const history = buildHistoryFromTurns(turnsRef.current);
    posthog.capture("graph_chat_question_asked", {
      query_length: query.length,
      is_follow_up: history.length > 0,
    });
    const turnId = nextTurnId();
    runningTurnIdRef.current = turnId;
    replayTurnIdRef.current = turnId;

    // Everything dims the moment the question is sent, and any replay still
    // running from the last question is dropped where it stands.
    begin();
    setQuestion("");
    setActiveTurnId(turnId);
    setTurns((current) => [
      ...current,
      {
        id: turnId,
        query,
        stages: [],
        pack: null,
        answer: "",
        citations: [],
        citedNodeIds: [],
        highlights: new Map(),
        finish: null,
        notice: null,
        error: null,
        model: null,
        running: true,
      },
    ]);

    const turnHighlights = new Map<string, ChatHighlight>();
    const recordPromotions = (nodes: ReplayPromotion[]) => {
      for (const node of nodes) promoteHighlight(turnHighlights, node);
    };

    let sawDone = false;
    let expandedNodes = 0;
    try {
      for await (const event of streamGraphChat(
        query,
        controller.signal,
        history,
        activeMetadataFilter ? { metadata: activeMetadataFilter } : undefined,
      )) {
        switch (event.type) {
          case "start":
            break;
          case "seeds": {
            reportNodesSeen(event.nodes.map((node) => node.id));
            const nodes = event.nodes.map(
              (node): ReplayPromotion => ({
                id: node.id,
                state: "seed",
                hops: 0,
                arm: event.arm,
              }),
            );
            recordPromotions(nodes);
            push({
              stage: {
                key: `arm:${event.arm}`,
                label: ARM_LABEL[event.arm] ?? "Searched",
                detail: n(event.nodes.length, "note"),
                elapsedMs: event.elapsedMs,
              },
              nodes,
            });
            break;
          }
          case "fused": {
            reportNodesSeen(event.nodes.map((node) => node.id));
            const nodes = event.nodes.map(
              (node): ReplayPromotion => ({ id: node.id, state: "seed", hops: 0 }),
            );
            recordPromotions(nodes);
            push({
              stage: {
                key: "fused",
                label: "Combined the matches",
                detail: n(event.nodes.length, "note"),
                elapsedMs: event.elapsedMs,
              },
              nodes,
            });
            break;
          }
          case "expand": {
            reportNodesSeen([event.seedNodeId, ...event.nodes.map((node) => node.id)]);
            expandedNodes += event.nodes.length;
            const nodes = event.nodes.map(
              (node): ReplayPromotion => ({ id: node.id, state: "expanded", hops: node.hops }),
            );
            recordPromotions(nodes);
            push({
              stage: {
                key: "expand",
                label: "Followed links",
                detail: expandedNodes ? `+${n(expandedNodes, "related note")}` : "No new notes",
                elapsedMs: event.elapsedMs,
              },
              nodes,
            });
            break;
          }
          case "rank":
            reportNodesSeen(event.nodes.map((node) => node.id));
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
            reportNodesSeen(event.atoms.map((atom) => atom.id));
            const nodes = event.atoms.map(
              (atom): ReplayPromotion => ({ id: atom.id, state: "packed", hops: atom.hops }),
            );
            recordPromotions(nodes);
            const snapshot = new Map(turnHighlights);
            updateTurn(turnId, (turn) => ({ ...turn, pack: event.atoms, highlights: snapshot }));
            onPacked(event.atoms.map((atom) => atom.id));
            push({
              stage: {
                key: "pack",
                label: event.truncated ? "Picked notes, up to the budget" : "Picked the best notes",
                detail: `${n(event.atoms.length, "note")} · ${event.spentTokens.toLocaleString()} of ${event.tokenBudget.toLocaleString()} tokens`,
                elapsedMs: event.elapsedMs,
              },
              nodes,
            });
            break;
          }
          case "answer_start":
            updateTurn(turnId, (turn) => ({ ...turn, model: event.model }));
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
            updateTurn(turnId, (turn) => ({ ...turn, answer: turn.answer + event.text }));
            break;
          case "notice":
            updateTurn(turnId, (turn) => ({
              ...turn,
              notice: { code: event.code, message: event.message },
            }));
            break;
          case "error":
            updateTurn(turnId, (turn) => ({ ...turn, error: event.message }));
            break;
          case "done": {
            sawDone = true;
            const doneIds: string[] = [...event.citedNodeIds];
            for (const citation of event.citations) {
              if (citation.nodeId) doneIds.push(citation.nodeId);
            }
            reportNodesSeen(doneIds);
            posthog.capture("graph_chat_answer_completed", {
              finish: event.finish,
              cited_note_count: event.citedNodeIds.length,
              elapsed_ms: event.elapsedMs,
            });
            const nodes = event.citedNodeIds.map((id): ReplayPromotion => ({ id, state: "cited" }));
            recordPromotions(nodes);
            const snapshot = new Map(turnHighlights);
            updateTurn(turnId, (turn) => ({
              ...turn,
              finish: event.finish,
              citations: event.citations,
              citedNodeIds: event.citedNodeIds,
              ...(event.sources ? { sources: event.sources } : {}),
              highlights: snapshot,
            }));
            push({
              stage: {
                key: "done",
                label: "Done",
                detail: `Cited ${n(event.citedNodeIds.length, "note")}`,
                elapsedMs: event.elapsedMs,
              },
              nodes,
            });
            break;
          }
        }
      }
      if (!sawDone && !controller.signal.aborted) {
        // The body ended without a terminal event: a proxy timeout, a dropped
        // connection, a restarted server. Say that, rather than presenting a
        // half-answer as finished.
        updateTurn(turnId, (turn) => ({
          ...turn,
          finish: "dropped",
          error: "The connection closed before the answer finished. What you see above is everything that arrived.",
        }));
      }
    } catch (cause) {
      if (!controller.signal.aborted) {
        if (cause instanceof PlanLimitClientError) {
          notifyBillingUpdated();
          updateTurn(turnId, (turn) => ({
            ...turn,
            finish: "error",
            error: null,
            limitError: {
              code: cause.code,
              plan: cause.plan,
              metric: cause.metric,
              used: cause.used,
              limit: cause.limit,
              message: cause.message,
              ...(cause.resetsAt ? { resetsAt: cause.resetsAt } : {}),
            },
          }));
        } else {
          updateTurn(turnId, (turn) => ({
            ...turn,
            finish: "error",
            error: cause instanceof Error ? cause.message : "Graph chat failed.",
          }));
        }
      }
    } finally {
      const snapshot = new Map(turnHighlights);
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
      if (runningTurnIdRef.current === turnId) {
        runningTurnIdRef.current = null;
      }
      updateTurn(turnId, (turn) => ({
        ...turn,
        running: false,
        highlights: snapshot,
        finish: turn.finish ?? (controller.signal.aborted ? "stopped" : null),
      }));
    }
  }, [question, running, begin, push, onPacked, reportNodesSeen, setTurns, updateTurn, activeMetadataFilter]);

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
        <button
          type="button"
          className="chat-ghost chat-icon"
          data-active={activeMetadataFilter || filterOpen ? "" : undefined}
          aria-expanded={filterOpen}
          aria-label="Filter chat by metadata"
          title="Filter retrieval by metadata (e.g. project=billing)"
          onClick={() => setFilterOpen((open) => !open)}
        >
          <SlidersHorizontal size={14} aria-hidden />
        </button>
        {turns.length > 0 ? (
          <button type="button" className="chat-ghost" onClick={reset}>
            New chat
          </button>
        ) : null}
        <button type="button" className="chat-ghost chat-icon" aria-label="Close chat" onClick={onClose}>
          <X size={16} aria-hidden />
        </button>
      </header>

      <div ref={scrollRef} className="chat-scroll">
        {turns.length === 0 ? (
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
          <div className="chat-thread">
            {turns.map((turn) => {
              const isActive = activeTurnId === turn.id;
              const turnBusy = turn.running || (isActive && replay.isReplaying);
              const hasHighlights = Boolean(turn.highlights && turn.highlights.size > 0);
              return (
                <section
                  key={turn.id}
                  className="chat-turn"
                  data-active={turns.length > 1 && isActive ? "" : undefined}
                >
                  <p className="chat-q">{turn.query}</p>

                  {turn.stages.length > 0 && (narrow || !turnBusy) ? (
                    <RetrievalTrace
                      key={turn.id}
                      stages={turn.stages}
                      running={turnBusy}
                      model={turn.model}
                      onToggle={(open) => {
                        if (open && !busy) inspectTurn(turn);
                      }}
                    />
                  ) : turnBusy && !turn.answer ? (
                    <p className="chat-wait">
                      <span className="thk-word shimmer">{progressPhrase(turn.stages, turn.model)}…</span>
                    </p>
                  ) : null}

                  {turn.answer ? (
                    <CitedAnswer
                      answer={turn.answer}
                      pack={turn.pack}
                      citations={turn.citations}
                      citedNodeIds={turn.citedNodeIds}
                      sources={turn.sources}
                      streaming={turn.running}
                      lastWritten={lastWritten}
                      dark={dark}
                      onFocusNode={(nodeId) => {
                        if (!busy && !isActive && hasHighlights) inspectTurn(turn);
                        onFocusNode(nodeId);
                      }}
                      onHoverNode={onHoverNode}
                    />
                  ) : null}

                  {((turn.model && turn.answer) || (!turnBusy && hasHighlights && (turns.length > 1 || !isActive))) ? (
                    <div className="chat-turn-foot">
                      {turn.model && turn.answer ? <p className="chat-model">{turn.model}</p> : null}
                      {!turnBusy && hasHighlights && (turns.length > 1 || !isActive) ? (
                        isActive ? (
                          <span className="chat-turn-on">
                            <span className="chat-turn-dot" aria-hidden />
                            On graph
                          </span>
                        ) : (
                          <button
                            type="button"
                            className="chat-turn-graph"
                            disabled={busy}
                            onClick={() => {
                              playTick(0.5);
                              inspectTurn(turn);
                            }}
                          >
                            Show on graph
                          </button>
                        )
                      ) : null}
                    </div>
                  ) : null}

                  {turn.notice ? (
                    <div className="chat-note" role="status">
                      <strong>{turn.notice.code === "model_not_configured" ? "No model configured" : "Nothing retrieved"}</strong>
                      <span>{turn.notice.message}</span>
                    </div>
                  ) : null}
                  {turn.limitError ? (
                    <PlanLimitCard limitError={turn.limitError} onNavigateUsage={onNavigateUsage} />
                  ) : turn.error ? (
                    <div className="chat-note" data-tone="error" role="alert">
                      <strong>{turn.finish === "dropped" ? "Connection closed" : "Graph chat failed"}</strong>
                      <span>{turn.error}</span>
                    </div>
                  ) : null}
                  {turn.finish === "no_results" && turn.pack?.length === 0 ? (
                    <p className="chat-muted">The graph stayed dark because retrieval returned nothing: no note matched, lexically or semantically.</p>
                  ) : null}
                  {turn.finish === "stopped" ? (
                    <p className="chat-muted">Stopped.</p>
                  ) : null}
                </section>
              );
            })}
          </div>
        )}
      </div>

      {activeMetadataFilter || filterOpen || parsedFilter.error ? (
        <div className="chat-filter-bar">
          {activeMetadataFilter ? (
            <span className="chat-filter-pill" title={`Metadata: ${activeFilterSummary}`}>
              <button
                type="button"
                className="chat-filter-pill-btn"
                onClick={() => setFilterOpen(true)}
              >
                <span className="chat-filter-pill-label">Metadata:</span>
                <span className="chat-filter-pill-val">{activeFilterSummary}</span>
              </button>
              <button
                type="button"
                className="chat-filter-pill-clear"
                aria-label="Clear chat metadata filter"
                onClick={clearFilter}
              >
                <X size={11} aria-hidden />
              </button>
            </span>
          ) : null}
          {filterOpen || parsedFilter.error ? (
            <div className="chat-filter-row">
              <input
                type="text"
                value={rawFilterInput}
                onChange={(event) => updateFilterInput(event.target.value)}
                placeholder="project=billing, env=prod or JSON"
                aria-label="Chat metadata filter"
                data-invalid={parsedFilter.error ? "" : undefined}
                className="chat-filter-input"
              />
              {rawFilterInput ? (
                <button
                  type="button"
                  className="chat-ghost chat-icon"
                  aria-label="Clear filter input"
                  onClick={clearFilter}
                >
                  <X size={13} aria-hidden />
                </button>
              ) : null}
            </div>
          ) : null}
          {parsedFilter.error ? (
            <p className="chat-filter-err" role="alert">
              {parsedFilter.error}
            </p>
          ) : null}
        </div>
      ) : null}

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
          placeholder={turns.length > 0 ? "Ask a follow-up…" : "Ask your memory anything…"}
        />
      </div>
    </div>
  );
}
