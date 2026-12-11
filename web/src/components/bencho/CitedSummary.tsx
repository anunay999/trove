import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { playTick } from "./sounds";
import "./charts.css";

export interface CitedSummaryCitation {
  sourceId: string;
  title: string;
  kind: string;
  uri: string | null;
  excerpt?: string | null;
}

export interface CitedSummaryProps {
  summary: string;
  citations: CitedSummaryCitation[];
  activeCitationId?: string | null;
  onSelectCitation?: (sourceId: string | null) => void;
}

interface ParsedSentence {
  leadWords: string;
  lastWord: string;
  cites: number[];
}

const CARD_W = 264;
const MAX_CHIPS = 8;

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "into", "over", "have",
  "been", "were", "their", "about", "there", "which", "when", "where", "while",
]);

function tokenize(text: string): Set<string> {
  const words = text.toLowerCase().match(/[a-z0-9]{4,}/g) ?? [];
  const set = new Set<string>();
  for (const w of words) {
    if (!STOP_WORDS.has(w)) set.add(w);
  }
  return set;
}

function splitSentences(raw: string): string[] {
  const clean = raw.replace(/\s+/g, " ").trim();
  if (!clean) return [];
  const parts = clean
    .split(/(?<=[.!?])\s+(?=[A-Z0-9"'`(])/)
    .map((s) => s.trim())
    .filter(Boolean);
  return parts.length > 0 ? parts : [clean];
}

function parseSummaryWithCitations(
  summary: string,
  citations: CitedSummaryCitation[],
): ParsedSentence[] {
  const rawSentences = splitSentences(summary);
  if (rawSentences.length === 0) return [];

  const cap = Math.min(citations.length, MAX_CHIPS);
  const hasInlineMarkers = cap > 0 && rawSentences.some((s) => /\[(\d+)\]/.test(s));

  const assigned: number[][] = rawSentences.map((s) => {
    if (!hasInlineMarkers) return [];
    const found: number[] = [];
    for (const match of s.matchAll(/\[(\d+)\]/g)) {
      const idx = Number(match[1]) - 1;
      if (idx >= 0 && idx < cap && !found.includes(idx)) found.push(idx);
    }
    return found;
  });

  if (!hasInlineMarkers && cap > 0) {
    const sentenceTokens = rawSentences.map((s) => tokenize(s));
    const used = new Set<number>();

    // First pass: score each citation against sentences by lexical overlap
    for (let ci = 0; ci < cap; ci++) {
      const cit = citations[ci];
      const citTokens = tokenize(`${cit.title} ${cit.excerpt ?? ""}`);
      let bestIdx = -1;
      let bestScore = 0;
      for (let si = 0; si < rawSentences.length; si++) {
        let overlap = 0;
        for (const tok of citTokens) {
          if (sentenceTokens[si].has(tok)) overlap += 1;
        }
        if (overlap > bestScore) {
          bestScore = overlap;
          bestIdx = si;
        }
      }
      if (bestIdx >= 0 && bestScore > 0 && assigned[bestIdx].length < 3) {
        assigned[bestIdx].push(ci);
        used.add(ci);
      }
    }

    // Second pass: distribute remaining citations cleanly across sentences
    let cursor = 0;
    for (let ci = 0; ci < cap; ci++) {
      if (used.has(ci)) continue;
      // Prefer a sentence that doesn't have a citation yet
      let target = assigned.findIndex((list) => list.length === 0);
      if (target < 0) {
        target = Math.min(rawSentences.length - 1, Math.floor((cursor * rawSentences.length) / Math.max(1, cap)));
        cursor += 1;
      }
      if (!assigned[target].includes(ci)) {
        assigned[target].push(ci);
      }
    }

    // Sort chip indices within each sentence ascending
    for (const list of assigned) list.sort((a, b) => a - b);
  }

  return rawSentences.map((s, idx) => {
    const stripped = hasInlineMarkers ? s.replace(/\s*\[(\d+)\]/g, "").trim() : s;
    const words = stripped.split(/\s+/);
    const lastWord = words.pop() ?? "";
    const leadWords = words.join(" ");
    return {
      leadWords,
      lastWord,
      cites: assigned[idx] ?? [],
    };
  });
}

function shortUri(uri: string | null): string | null {
  if (!uri) return null;
  try {
    const u = new URL(uri);
    const path = u.pathname === "/" ? "" : u.pathname;
    return `${u.hostname.replace(/^www\./, "")}${path}`;
  } catch {
    return uri;
  }
}

export function CitedSummary({
  summary,
  citations,
  activeCitationId,
  onSelectCitation,
}: CitedSummaryProps) {
  const root = useRef<HTMLDivElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const hideTimer = useRef<number>(0);

  const [hov, setHov] = useState<{ k: number; srcIdx: number } | null>(null);
  const [pillHov, setPillHov] = useState<number | null>(null);
  const [localPinId, setLocalPinId] = useState<string | null>(null);
  const [cardSrcIdx, setCardSrcIdx] = useState(0);
  const [place, setPlace] = useState<{ x: number; y: number; w: number; below: boolean; slide: boolean } | null>(null);

  const visibleCitations = useMemo(() => citations.slice(0, MAX_CHIPS), [citations]);
  const sentences = useMemo(
    () => parseSummaryWithCitations(summary, visibleCitations),
    [summary, visibleCitations],
  );

  const pinnedId = activeCitationId !== undefined ? activeCitationId : localPinId;
  const pinnedIdx = useMemo(() => {
    if (!pinnedId) return null;
    const found = visibleCitations.findIndex((c) => c.sourceId === pinnedId);
    return found >= 0 ? found : null;
  }, [pinnedId, visibleCitations]);

  const litIdx = hov?.srcIdx ?? pillHov ?? pinnedIdx;

  const measure = useCallback((k: number, slide: boolean) => {
    const r = root.current;
    const cd = card.current;
    const chip = r?.querySelector<HTMLElement>(`.ctn-chip[data-k="${k}"]`) ?? null;
    if (!r || !chip || !cd) return;

    const rr = r.getBoundingClientRect();
    const cr = chip.getBoundingClientRect();
    const containerW = r.offsetWidth || rr.width || 320;
    const cardW = Math.min(CARD_W, Math.max(200, containerW));
    const scale = rr.width / containerW || 1;

    const cx = (cr.left + cr.width / 2 - rr.left) / scale;
    const top = (cr.top - rr.top) / scale;
    const bot = (cr.bottom - rr.top) / scale;
    const h = cd.offsetHeight || 96;

    const below = top - h - 8 < -16;
    const x = Math.min(Math.max(0, containerW - cardW), Math.max(0, cx - cardW / 2));
    setPlace({ x, y: below ? bot + 8 : top - h - 8, w: cardW, below, slide });
  }, []);

  const enterChip = (k: number, srcIdx: number) => {
    window.clearTimeout(hideTimer.current);
    const alreadyShowing = hov !== null;
    setHov({ k, srcIdx });
    setCardSrcIdx(srcIdx);
    measure(k, alreadyShowing);
  };

  const leaveChip = () => {
    window.clearTimeout(hideTimer.current);
    hideTimer.current = window.setTimeout(() => {
      hideTimer.current = 0;
      setHov(null);
    }, 280);
  };

  useEffect(() => () => window.clearTimeout(hideTimer.current), []);

  useLayoutEffect(() => {
    if (hov) measure(hov.k, true);
  }, [cardSrcIdx, hov, measure]);

  const toggleSelect = (srcIdx: number) => {
    const cit = visibleCitations[srcIdx];
    if (!cit) return;
    playTick(0.45);
    const next = pinnedId === cit.sourceId ? null : cit.sourceId;
    if (activeCitationId === undefined) setLocalPinId(next);
    onSelectCitation?.(next);
  };

  const activeCardCit = visibleCitations[cardSrcIdx] ?? visibleCitations[0] ?? null;

  if (!summary.trim()) {
    return null;
  }

  let chipCounter = 0;

  return (
    <div className="ctn" ref={root}>
      <p className="ctn-a">
        {sentences.map((sn, si) => {
          const isLit = litIdx !== null && sn.cites.includes(litIdx);
          return (
            <Fragment key={si}>
              <span className="ctn-s" data-lit={isLit ? "" : undefined}>
                {sn.leadWords ? `${sn.leadWords} ` : ""}
                <span className="ctn-tail">
                  {sn.lastWord}
                  {sn.cites.map((srcIdx) => {
                    const cit = visibleCitations[srcIdx];
                    if (!cit) return null;
                    const k = chipCounter++;
                    return (
                      <button
                        key={`${si}-${srcIdx}`}
                        type="button"
                        className="ctn-chip"
                        data-k={k}
                        data-on={litIdx === srcIdx || undefined}
                        aria-label={`Source ${srcIdx + 1}: ${cit.title}`}
                        aria-pressed={pinnedIdx === srcIdx}
                        onPointerEnter={() => enterChip(k, srcIdx)}
                        onPointerLeave={leaveChip}
                        onFocus={() => enterChip(k, srcIdx)}
                        onBlur={leaveChip}
                        onClick={(e) => {
                          e.stopPropagation();
                          toggleSelect(srcIdx);
                        }}
                      >
                        {srcIdx + 1}
                      </button>
                    );
                  })}
                </span>
              </span>
              {si < sentences.length - 1 ? " " : ""}
            </Fragment>
          );
        })}
      </p>

      {visibleCitations.length > 0 && (
        <div className="ctn-foot" role="list" aria-label="Cited sources">
          {visibleCitations.map((cit, i) => (
            <button
              key={cit.sourceId}
              type="button"
              className="ctn-pill"
              data-on={litIdx === i || undefined}
              data-pin={pinnedIdx === i || undefined}
              aria-pressed={pinnedIdx === i}
              onPointerEnter={() => setPillHov(i)}
              onPointerLeave={() => setPillHov((prev) => (prev === i ? null : prev))}
              onClick={(e) => {
                e.stopPropagation();
                toggleSelect(i);
              }}
            >
              <span className="ctn-mark">{i + 1}</span>
              <span className="ctn-site">{cit.title}</span>
            </button>
          ))}
        </div>
      )}

      {activeCardCit && (
        <div
          ref={card}
          className="ctn-card"
          aria-hidden="true"
          data-show={hov && place ? "" : undefined}
          data-slide={place?.slide || undefined}
          data-below={place?.below || undefined}
          style={{
            width: place?.w ?? CARD_W,
            translate: place ? `${place.x}px ${place.y}px` : undefined,
          }}
        >
          <div className="ctn-card-head">
            <span className="ctn-mark">{cardSrcIdx + 1}</span>
            <span className="ctn-card-kind">{activeCardCit.kind || "source"}</span>
            {shortUri(activeCardCit.uri) && (
              <span className="ctn-card-uri">{shortUri(activeCardCit.uri)}</span>
            )}
          </div>
          <div className="ctn-card-title">{activeCardCit.title}</div>
          {activeCardCit.excerpt && (
            <div className="ctn-card-snip">{activeCardCit.excerpt}</div>
          )}
        </div>
      )}
    </div>
  );
}
