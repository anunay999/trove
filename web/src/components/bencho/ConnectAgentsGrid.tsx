import { type CSSProperties, useEffect, useMemo, useRef, useState } from "react";
import { ArrowRight, Check, Copy, Plug } from "lucide-react";
import type { LeaderboardEntry } from "../../lib/api";
import { playGlint, playTick } from "./sounds";
import "./charts.css";

export interface ConnectAgentsGridProps {
  entries: LeaderboardEntry[];
  scope: "mine" | "team";
  onOpenAgents?: () => void;
  onCopyInstall?: () => void;
  installCopied?: boolean;
}

const INSTALL_CMD = "npx skills add anunay999/trove -g";
const MAX_TILES = 6;

interface AgentTile {
  key: string;
  name: string;
  memoriesSaved: number;
  recalls: number;
  sourcesAdded: number;
  activeDays: number;
  peak: number;
  width: number;
  seed: number;
}

function formatCompact(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (n >= 10_000) return `${Math.round(n / 1_000)}k`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  return n.toLocaleString("en-US");
}

function hashSeed(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) % 997;
}

function buildSparkHeights(tile: AgentTile, intensity: number, bars: number): number[] {
  const scale = 0.42 + 0.58 * intensity;
  const peak = (tile.peak / 16) * bars;
  const width = (tile.width / 16) * bars;
  return Array.from({ length: bars }, (_, i) => {
    const bell = Math.exp(-(((i - peak) / width) ** 2));
    const grain =
      (((Math.sin((i + 1) * 12.9898 + tile.seed * 78.233) * 43758.5453) % 1) + 1) % 1;
    const raw = 4 + (17 * bell + 3 * grain) * scale;
    return Math.max(3, Math.min(24, Math.round(raw)));
  });
}

export function ConnectAgentsGrid({
  entries,
  scope,
  onOpenAgents,
  onCopyInstall,
  installCopied,
}: ConnectAgentsGridProps) {
  const root = useRef<HTMLDivElement>(null);
  const [inView, setInView] = useState(() => typeof IntersectionObserver === "undefined");
  const [localCopied, setLocalCopied] = useState(false);
  const copyTimer = useRef<number | undefined>(undefined);

  const tiles = useMemo<AgentTile[]>(() => {
    const sorted = [...entries].sort((a, b) => {
      const scoreDiff =
        b.memoriesSaved * 4 + b.recalls - (a.memoriesSaved * 4 + a.recalls);
      if (scoreDiff !== 0) return scoreDiff;
      return b.activeDays - a.activeDays;
    });

    return sorted.slice(0, MAX_TILES).map((entry) => {
      const seed = hashSeed(entry.id || entry.name);
      return {
        key: `entry-${entry.id}`,
        name: entry.name,
        memoriesSaved: entry.memoriesSaved,
        recalls: entry.recalls,
        sourcesAdded: entry.sourcesAdded,
        activeDays: entry.activeDays,
        peak: 4.5 + (seed % 7),
        width: 2.8 + (seed % 3) * 0.55,
        seed,
      };
    });
  }, [entries]);

  const barCount = tiles.length === 1 ? 24 : 16;

  const maxActivity = useMemo(() => {
    let top = 1;
    for (const t of tiles) {
      const score = t.memoriesSaved + t.recalls;
      if (score > top) top = score;
    }
    return top;
  }, [tiles]);

  const sparkHeights = useMemo(
    () =>
      tiles.map((t) => {
        const score = t.memoriesSaved + t.recalls;
        const intensity = score > 0 ? Math.min(1, Math.sqrt(score / maxActivity)) : 0.15;
        return buildSparkHeights(t, intensity, barCount);
      }),
    [tiles, maxActivity, barCount],
  );

  useEffect(() => {
    const el = root.current;
    if (!el || inView || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver(
      (items) => {
        if (items.some((item) => item.isIntersecting)) {
          setInView(true);
          io.disconnect();
        }
      },
      { threshold: 0.15 },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [inView]);

  useEffect(() => () => window.clearTimeout(copyTimer.current), []);

  const copied = installCopied ?? localCopied;

  const handleCopy = () => {
    playGlint(0.6);
    if (onCopyInstall) {
      onCopyInstall();
      return;
    }
    void navigator.clipboard?.writeText(INSTALL_CMD).catch(() => undefined);
    setLocalCopied(true);
    window.clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => setLocalCopied(false), 1800);
  };

  const handleOpenAgents = () => {
    playTick(0.45);
    onOpenAgents?.();
  };

  return (
    <section
      ref={root}
      className="cns"
      data-in={inView ? "" : undefined}
      aria-label={scope === "team" ? "Team contributors and agents" : "Connected agents"}
    >
      <div className="cns-head">
        <div className="cns-titles">
          <span className="cns-title">
            {scope === "team" ? "Team contributors" : "Connected agents"}
          </span>
          <span className="cns-sub">
            {scope === "team"
              ? "Members and coding clients syncing to shared memory"
              : "Active clients syncing to your graph"}
          </span>
        </div>
        <span className="cns-pill">
          {entries.length > 0 ? (
            <>
              <span key={entries.length} className="cns-count">
                {entries.length}
              </span>
              &nbsp;active
            </>
          ) : (
            "No clients yet"
          )}
        </span>
      </div>

      {tiles.length > 0 ? (
        <div
          className="cns-grid"
          style={
            tiles.length === 1
              ? { gridTemplateColumns: "minmax(0, 1fr)" }
              : undefined
          }
        >
          {tiles.map((tile, idx) => {
            const hasCounts = tile.memoriesSaved > 0 || tile.recalls > 0;
            const fallbackLabel =
              tile.activeDays > 0 ? `Active · ${tile.activeDays}d` : "Connected";
            return (
              <button
                key={tile.key}
                type="button"
                className="cns-tile"
                data-state="on"
                style={{ "--t": idx } as CSSProperties}
                onClick={handleOpenAgents}
                aria-label={
                  hasCounts
                    ? `${tile.name}: ${tile.memoriesSaved} saved, ${tile.recalls} recalls`
                    : `${tile.name}: ${fallbackLabel}`
                }
              >
                <span className="cns-top">
                  <span className="cns-swatch" aria-hidden="true" />
                  <span className="cns-name">{tile.name}</span>
                  <span className="cns-btn" aria-hidden="true">
                    <Check size={12} strokeWidth={2.4} />
                  </span>
                </span>

                <span className="cns-spark" aria-hidden="true">
                  {sparkHeights[idx].map((h, barIdx) => (
                    <span
                      key={barIdx}
                      className="cns-bar"
                      style={
                        {
                          height: h,
                          "--b": barIdx,
                          "--d": `${barIdx * 14}ms`,
                        } as CSSProperties
                      }
                    />
                  ))}
                </span>

                <span className="cns-cap">
                  {hasCounts ? (
                    <>
                      <span className="cns-num">
                        {formatCompact(tile.memoriesSaved)}
                      </span>{" "}
                      saved
                      {" · "}
                      <span className="cns-num">
                        {formatCompact(tile.recalls)}
                      </span>{" "}
                      recalls
                    </>
                  ) : (
                    fallbackLabel
                  )}
                </span>
              </button>
            );
          })}
        </div>
      ) : (
        <button
          type="button"
          onClick={handleOpenAgents}
          disabled={!onOpenAgents}
          className="flex w-full items-center justify-between gap-3 rounded-[10px] border border-dashed border-border bg-background/40 px-3.5 py-4 text-left transition-colors hover:border-foreground/25 hover:bg-card disabled:cursor-default disabled:hover:border-border"
        >
          <div className="flex min-w-0 items-center gap-3">
            <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-card text-muted-foreground">
              <Plug size={14} strokeWidth={1.8} aria-hidden="true" />
            </span>
            <div className="min-w-0">
              <p className="text-[13px] font-medium text-foreground">
                {scope === "team"
                  ? "No active contributors yet"
                  : "Connect your first client"}
              </p>
              <p className="mt-0.5 text-[12px] text-muted-foreground">
                {scope === "team"
                  ? "Connect a client or save a shared memory to appear here."
                  : "Link Claude Code, Cursor, or any MCP client to sync memory."}
              </p>
            </div>
          </div>
          {onOpenAgents ? (
            <ArrowRight
              size={14}
              strokeWidth={2}
              className="shrink-0 text-muted-foreground"
              aria-hidden="true"
            />
          ) : null}
        </button>
      )}

      <div className="cns-cmd-bar">
        <code className="cns-cmd-code" title={INSTALL_CMD}>
          {INSTALL_CMD}
        </code>
        <div className="cns-cmd-actions">
          <button
            type="button"
            className="cns-cmd-btn"
            data-copied={copied || undefined}
            onClick={handleCopy}
            aria-label={copied ? "Install command copied" : "Copy install command"}
          >
            {copied ? (
              <>
                <Check size={12} strokeWidth={2.2} aria-hidden="true" />
                Copied
              </>
            ) : (
              <>
                <Copy size={12} strokeWidth={2} aria-hidden="true" />
                Copy
              </>
            )}
          </button>
          {onOpenAgents && (
            <button
              type="button"
              className="cns-setup-link"
              onClick={handleOpenAgents}
            >
              Manage
              <ArrowRight size={12} strokeWidth={2} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>
    </section>
  );
}
