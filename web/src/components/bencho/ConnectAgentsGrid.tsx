import { type CSSProperties, useEffect, useMemo, useRef, useState } from "react";
import { animate } from "motion/react";
import { ArrowRight, Check, Copy, Plus } from "lucide-react";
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
const BARS = 16;
const MAX_TILES = 6;

interface KnownAgentSlot {
  key: string;
  label: string;
  matchers: readonly string[];
  peak: number;
  width: number;
}

const KNOWN_AGENTS: readonly KnownAgentSlot[] = [
  { key: "claude", label: "Claude Code", matchers: ["claude", "anthropic"], peak: 6.5, width: 3.3 },
  { key: "cursor", label: "Cursor", matchers: ["cursor"], peak: 8.5, width: 4.1 },
  { key: "codex", label: "Codex", matchers: ["codex", "openai"], peak: 10.5, width: 3.1 },
  { key: "windsurf", label: "Windsurf", matchers: ["windsurf", "codeium"], peak: 7.5, width: 2.9 },
  { key: "opencode", label: "OpenCode", matchers: ["opencode"], peak: 5.2, width: 2.8 },
  { key: "mcp", label: "MCP Agent", matchers: ["mcp", "agent", "cli"], peak: 9.2, width: 3.4 },
];

interface AgentTile {
  key: string;
  name: string;
  connected: boolean;
  memoriesSaved: number;
  recalls: number;
  sourcesAdded: number;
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

function findKnownSlot(entry: LeaderboardEntry): KnownAgentSlot | undefined {
  const hay = `${entry.id} ${entry.name}`.toLowerCase();
  return KNOWN_AGENTS.find((slot) => slot.matchers.some((m) => hay.includes(m)));
}

function buildSparkHeights(tile: AgentTile, intensity: number): number[] {
  const scale = tile.connected ? 0.42 + 0.58 * intensity : 0.36;
  return Array.from({ length: BARS }, (_, i) => {
    const bell = Math.exp(-(((i - tile.peak) / tile.width) ** 2));
    const grain = ((Math.sin((i + 1) * 12.9898 + tile.seed * 78.233) * 43758.5453) % 1 + 1) % 1;
    const raw = tile.connected
      ? 4 + (17 * bell + 3 * grain) * scale
      : 3 + (8 * bell + 2.5 * grain) * scale;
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
    const matchedBySlot = new Map<string, LeaderboardEntry[]>();
    const extras: LeaderboardEntry[] = [];

    for (const entry of entries) {
      if (scope === "team" && entry.kind === "member") {
        extras.push(entry);
        continue;
      }
      const slot = findKnownSlot(entry);
      if (slot) {
        const list = matchedBySlot.get(slot.key) ?? [];
        list.push(entry);
        matchedBySlot.set(slot.key, list);
      } else {
        extras.push(entry);
      }
    }

    const connectedTiles: AgentTile[] = [];
    const unconnectedTiles: AgentTile[] = [];

    // Live unmatched entries (e.g. team members or custom agent handles) go first
    for (const entry of extras) {
      const seed = hashSeed(entry.id || entry.name);
      connectedTiles.push({
        key: `entry-${entry.id}`,
        name: entry.name,
        connected: true,
        memoriesSaved: entry.memoriesSaved,
        recalls: entry.recalls,
        sourcesAdded: entry.sourcesAdded,
        peak: 4.5 + (seed % 7),
        width: 2.8 + (seed % 3) * 0.55,
        seed,
      });
    }

    // Merge known Trove agent slots
    for (let idx = 0; idx < KNOWN_AGENTS.length; idx++) {
      const slot = KNOWN_AGENTS[idx];
      const group = matchedBySlot.get(slot.key);
      if (group && group.length > 0) {
        const memoriesSaved = group.reduce((s, e) => s + e.memoriesSaved, 0);
        const recalls = group.reduce((s, e) => s + e.recalls, 0);
        const sourcesAdded = group.reduce((s, e) => s + e.sourcesAdded, 0);
        connectedTiles.push({
          key: slot.key,
          name: slot.label,
          connected: true,
          memoriesSaved,
          recalls,
          sourcesAdded,
          peak: slot.peak,
          width: slot.width,
          seed: idx + 11,
        });
      } else {
        unconnectedTiles.push({
          key: slot.key,
          name: slot.label,
          connected: false,
          memoriesSaved: 0,
          recalls: 0,
          sourcesAdded: 0,
          peak: slot.peak,
          width: slot.width,
          seed: idx + 11,
        });
      }
    }

    // Sort connected tiles by combined activity (memoriesSaved + recalls) descending
    connectedTiles.sort(
      (a, b) => b.memoriesSaved * 4 + b.recalls - (a.memoriesSaved * 4 + a.recalls),
    );

    return [...connectedTiles, ...unconnectedTiles].slice(0, MAX_TILES);
  }, [entries, scope]);

  const connectedCount = tiles.filter((t) => t.connected).length;
  const maxActivity = useMemo(() => {
    let top = 1;
    for (const t of tiles) {
      if (!t.connected) continue;
      const score = t.memoriesSaved + t.recalls * 0.25 + t.sourcesAdded * 2;
      if (score > top) top = score;
    }
    return top;
  }, [tiles]);

  const sparkHeights = useMemo(
    () =>
      tiles.map((t) => {
        const score = t.memoriesSaved + t.recalls * 0.25 + t.sourcesAdded * 2;
        const intensity = t.connected ? Math.min(1, Math.sqrt(score / maxActivity)) : 0;
        return buildSparkHeights(t, intensity);
      }),
    [tiles, maxActivity],
  );

  const coverage = tiles.length > 0 ? Math.round((connectedCount / tiles.length) * 100) : 0;
  const [shownPct, setShownPct] = useState(coverage);
  const shownRef = useRef(coverage);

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

  useEffect(() => {
    const reduced =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const ctrl = animate(shownRef.current, coverage, {
      duration: reduced ? 0.001 : 0.55,
      ease: [0.22, 1, 0.36, 1],
      onUpdate: (v) => {
        shownRef.current = v;
        setShownPct(v);
      },
    });
    return () => ctrl.stop();
  }, [coverage]);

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

  const handleTileClick = (tile: AgentTile) => {
    playTick(tile.connected ? 0.45 : 0.6);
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
              : "Coding clients connected to your graph"}
          </span>
        </div>
        <span className="cns-pill">
          <span key={connectedCount} className="cns-count">
            {connectedCount}
          </span>
          &nbsp;of {tiles.length}
        </span>
      </div>

      <div className="cns-grid">
        {tiles.map((tile, idx) => {
          const state = tile.connected ? "on" : "off";
          const hasCounts = tile.memoriesSaved > 0 || tile.recalls > 0;
          return (
            <button
              key={tile.key}
              type="button"
              className="cns-tile"
              data-state={state}
              style={{ "--t": idx } as CSSProperties}
              onClick={() => handleTileClick(tile)}
              aria-label={
                tile.connected
                  ? `${tile.name}: connected, ${tile.memoriesSaved} saved, ${tile.recalls} recalls`
                  : `${tile.name}: not connected, open setup`
              }
            >
              <span className="cns-top">
                <span className="cns-swatch" aria-hidden="true" />
                <span className="cns-name">{tile.name}</span>
                <span className="cns-btn" aria-hidden="true">
                  {tile.connected ? (
                    <Check size={12} strokeWidth={2.4} />
                  ) : (
                    <Plus size={13} strokeWidth={2} />
                  )}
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
                        "--d": `${tile.connected ? barIdx * 18 : 0}ms`,
                      } as CSSProperties
                    }
                  />
                ))}
              </span>

              <span className="cns-cap">
                {tile.connected ? (
                  hasCounts ? (
                    <>
                      <span className="cns-num">{formatCompact(tile.memoriesSaved)}</span> saved
                      {" · "}
                      <span className="cns-num">{formatCompact(tile.recalls)}</span> recalls
                    </>
                  ) : (
                    "Connected"
                  )
                ) : (
                  "Click to connect"
                )}
              </span>
            </button>
          );
        })}
      </div>

      <div className="cns-foot">
        <span className="cns-label">Setup</span>
        <span className="cns-segs" aria-hidden="true">
          {tiles.map((tile) => (
            <span
              key={tile.key}
              className="cns-seg"
              data-state={tile.connected ? "on" : "off"}
            >
              <span className="cns-seg-fill" />
            </span>
          ))}
        </span>
        <span className="cns-pct">{Math.round(shownPct)}%</span>
      </div>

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
              onClick={() => {
                playTick(0.45);
                onOpenAgents();
              }}
            >
              Setup
              <ArrowRight size={12} strokeWidth={2} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>
    </section>
  );
}
