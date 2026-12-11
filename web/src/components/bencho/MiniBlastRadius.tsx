import { type CSSProperties, type PointerEvent, useEffect, useId, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { ArrowUpRight } from "lucide-react";
import type { TopicBrief } from "../../lib/api";
import { playTick } from "./sounds";
import "./charts.css";

export interface MiniBlastRadiusProps {
  brief: TopicBrief;
  selectedNodeId?: string | null;
  onSelectNode?: (nodeId: string | null) => void;
  onExploreFullGraph?: (nodeId: string) => void;
}

type Hops = 1 | 2;
type NodeRole = "core" | "live" | "history" | "source";

interface PlacedNode {
  id: string;
  name: string;
  why: string;
  role: NodeRole;
  hop: 0 | 1 | 2;
  x: number;
  y: number;
  parentId?: string;
  px: number;
  py: number;
  index: number;
}

const OUT = [0.22, 1, 0.36, 1] as const;
const SETTLE = { type: "spring" as const, stiffness: 380, damping: 34 };
const LIVELY = { type: "spring" as const, stiffness: 500, damping: 18 };
const RING1_MAX = 10;
const RING2_MAX = 12;
const TIP_W = 176;
const TIP_H = 48;

function polar(cx: number, cy: number, deg: number, r: number) {
  const rad = (deg * Math.PI) / 180;
  return { x: cx + r * Math.sin(rad), y: cy - r * Math.cos(rad) };
}

function roleColorVar(role: NodeRole): CSSProperties {
  if (role === "live" || role === "core") {
    return { "--k": "var(--bra-live)" } as CSSProperties;
  }
  if (role === "history") {
    return { "--k": "var(--bra-amber)" } as CSSProperties;
  }
  return { "--k": "color-mix(in srgb, var(--foreground) 58%, var(--card))" } as CSSProperties;
}

function topicMonogram(title: string): string {
  const clean = title.trim();
  if (!clean) return "T";
  const words = clean.split(/\s+/).filter(Boolean);
  if (words.length >= 2) return `${words[0][0]}${words[1][0]}`.toUpperCase();
  return clean.slice(0, 2).toUpperCase();
}

function Fig({ v }: { v: number }) {
  return (
    <b className="bra-fig">
      <AnimatePresence mode="popLayout" initial={false}>
        <motion.span
          key={v}
          initial={{ y: 6, opacity: 0 }}
          animate={{ y: 0, opacity: 1 }}
          exit={{ y: -6, opacity: 0 }}
          transition={{ y: { duration: 0.22, ease: OUT }, opacity: { duration: 0.16, ease: "easeOut" } }}
        >
          {v}
        </motion.span>
      </AnimatePresence>
    </b>
  );
}

export function MiniBlastRadius({
  brief,
  selectedNodeId,
  onSelectNode,
  onExploreFullGraph,
}: MiniBlastRadiusProps) {
  const root = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const svg = useRef<SVGSVGElement>(null);
  const uid = useId();

  const [stageSize, setStageSize] = useState({ w: 280, h: 228 });
  const [hops, setHops] = useState<Hops>(2);
  const [seen, setSeen] = useState(() => typeof IntersectionObserver === "undefined");
  const [hoverId, setHoverId] = useState<string | null>(null);

  useEffect(() => {
    const el = stage.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const update = () => {
      const w = Math.max(220, Math.round(el.clientWidth || 280));
      const h = Math.max(220, Math.min(256, Math.round(w * 0.78)));
      setStageSize((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const el = root.current;
    if (!el || seen || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) {
          setSeen(true);
          io.disconnect();
        }
      },
      { threshold: 0.15 },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [seen]);

  const { w: W, h: H } = stageSize;
  const cx = W / 2;
  const cy = H / 2;
  const maxR = Math.min(cx, cy) - 18;
  const r1 = Math.max(46, Math.round(maxR * 0.53));
  const r2 = Math.max(82, Math.round(maxR * 0.96));

  const layout = useMemo(() => {
    const centre: PlacedNode = {
      id: brief.nodeId,
      name: brief.title,
      why: brief.vitalityReason || `${brief.type} · ${brief.vitality}`,
      role: "core",
      hop: 0,
      x: cx,
      y: cy,
      px: cx,
      py: cy,
      index: 0,
    };

    const seenIds = new Set<string>([brief.nodeId]);

    const riskCandidates: Array<{ id: string; name: string; why: string }> = [];
    for (const s of brief.supersededBeliefs) {
      if (seenIds.has(s.nodeId)) continue;
      seenIds.add(s.nodeId);
      riskCandidates.push({
        id: s.nodeId,
        name: s.title,
        why: s.supersededBy ? `Replaced by ${s.supersededBy.title}` : `Superseded · ${s.predicate}`,
      });
    }
    for (const q of brief.openQuestions) {
      if (seenIds.has(q.nodeId)) continue;
      seenIds.add(q.nodeId);
      riskCandidates.push({
        id: q.nodeId,
        name: q.title,
        why: `${q.kind.replace(/_/g, " ")} · ${q.message}`,
      });
    }

    const liveCandidates: Array<{ id: string; name: string; why: string }> = [];
    for (const b of brief.activeBeliefs) {
      if (seenIds.has(b.nodeId)) continue;
      seenIds.add(b.nodeId);
      const isRiskState = b.vitality === "contested" || b.vitality === "fading" || b.vitality === "superseded";
      if (isRiskState) {
        riskCandidates.push({
          id: b.nodeId,
          name: b.title,
          why: `${b.vitality} · ${b.predicate}`,
        });
      } else {
        liveCandidates.push({
          id: b.nodeId,
          name: b.title,
          why: `${b.predicate.replace(/_/g, " ")} · ${b.type}`,
        });
      }
    }

    // Ring 1: balance up to 10 nodes so superseded/open questions remain visible alongside live beliefs
    const riskQuota = Math.min(riskCandidates.length, Math.max(3, RING1_MAX - liveCandidates.length));
    const liveQuota = Math.min(liveCandidates.length, RING1_MAX - riskQuota);
    const ring1Raw: Array<{ id: string; name: string; why: string; role: NodeRole }> = [
      ...liveCandidates.slice(0, liveQuota).map((item) => ({ ...item, role: "live" as const })),
      ...riskCandidates.slice(0, riskQuota).map((item) => ({ ...item, role: "history" as const })),
    ];

    const ring1: PlacedNode[] = ring1Raw.map((item, i) => {
      const deg = (i * 360) / Math.max(1, ring1Raw.length);
      const pos = polar(cx, cy, deg, r1);
      return {
        id: item.id,
        name: item.name,
        why: item.why,
        role: item.role,
        hop: 1,
        x: pos.x,
        y: pos.y,
        parentId: brief.nodeId,
        px: cx,
        py: cy,
        index: i,
      };
    });

    // Ring 2: up to 12 citations + overflow beliefs
    const ring2Raw: Array<{ id: string; name: string; why: string; role: NodeRole }> = [];
    for (const c of brief.citations.slice(0, 8)) {
      const cid = `source:${c.sourceId}`;
      if (seenIds.has(cid)) continue;
      seenIds.add(cid);
      ring2Raw.push({
        id: cid,
        name: c.title,
        why: `${c.kind || "source"} citation`,
        role: "source",
      });
    }
    for (const extra of liveCandidates.slice(liveQuota)) {
      if (ring2Raw.length >= RING2_MAX) break;
      ring2Raw.push({ ...extra, role: "live" });
    }
    for (const extra of riskCandidates.slice(riskQuota)) {
      if (ring2Raw.length >= RING2_MAX) break;
      ring2Raw.push({ ...extra, role: "history" });
    }

    const ring2: PlacedNode[] = ring2Raw.slice(0, RING2_MAX).map((item, i) => {
      const parent = ring1.length > 0 ? ring1[i % ring1.length] : centre;
      const siblingsCount = ring1.length > 0 ? Math.ceil(Math.min(ring2Raw.length, RING2_MAX) / ring1.length) : ring2Raw.length;
      const siblingSlot = ring1.length > 0 ? Math.floor(i / ring1.length) : i;
      const baseDeg = ring1.length > 0
        ? ((i % ring1.length) * 360) / ring1.length
        : (i * 360) / Math.max(1, ring2Raw.length);
      const spread = ring1.length > 0 ? Math.min(20, 140 / Math.max(2, ring1.length)) : 0;
      const offsetDeg = siblingsCount > 1
        ? (siblingSlot - (siblingsCount - 1) / 2) * spread
        : 0;
      const pos = polar(cx, cy, baseDeg + offsetDeg, r2);
      return {
        id: item.id,
        name: item.name,
        why: item.why,
        role: item.role,
        hop: 2,
        x: pos.x,
        y: pos.y,
        parentId: parent.id,
        px: parent.x,
        py: parent.y,
        index: i,
      };
    });

    return { centre, ring1, ring2, all: [centre, ...ring1, ...ring2] };
  }, [brief, cx, cy, r1, r2]);

  const hasRing2 = layout.ring2.length > 0;
  const effectiveHops: Hops = hasRing2 ? hops : 1;
  const shown = useMemo(
    () => (effectiveHops === 2 ? layout.all : [layout.centre, ...layout.ring1]),
    [effectiveHops, layout],
  );

  const activeId = hoverId ?? (selectedNodeId && shown.some((n) => n.id === selectedNodeId) ? selectedNodeId : null);
  const hot = activeId ? shown.find((n) => n.id === activeId) ?? null : null;

  const path = useMemo(() => {
    const set = new Set<string>();
    if (!hot) return set;
    set.add(hot.id);
    set.add(layout.centre.id);
    if (hot.parentId) set.add(hot.parentId);
    return set;
  }, [hot, layout.centre.id]);

  const hitTest = (e: PointerEvent<SVGSVGElement>): PlacedNode | null => {
    const box = svg.current?.getBoundingClientRect();
    if (!box || !box.width || !seen) return null;
    const x = ((e.clientX - box.left) / box.width) * W;
    const y = ((e.clientY - box.top) / box.height) * H;
    let best: PlacedNode | null = null;
    let bestDist = Infinity;
    for (const node of shown) {
      const d = Math.hypot(node.x - x, node.y - y);
      const reach = node.hop === 0 ? 22 : node.hop === 1 ? 16 : 13;
      if (d < reach && d < bestDist) {
        best = node;
        bestDist = d;
      }
    }
    return best;
  };

  const handleMove = (e: PointerEvent<SVGSVGElement>) => {
    const best = hitTest(e);
    const nextId = best?.id ?? null;
    if (nextId !== hoverId) setHoverId(nextId);
  };

  const handleClick = (e: PointerEvent<SVGSVGElement>) => {
    const best = hitTest(e);
    if (!best) return;
    playTick(0.45);
    if (best.id.startsWith("source:")) {
      onSelectNode?.(best.parentId ?? brief.nodeId);
      return;
    }
    onSelectNode?.(best.id === selectedNodeId ? null : best.id);
  };

  const counts = useMemo(() => {
    const nonCore = shown.filter((n) => n.hop > 0);
    return {
      live: nonCore.filter((n) => n.role === "live").length,
      history: nonCore.filter((n) => n.role === "history").length,
      sources: nonCore.filter((n) => n.role === "source").length,
    };
  }, [shown]);

  const tipW = Math.min(TIP_W, W - 8);
  const tipX = hot ? (hot.x >= cx ? 0 : Math.max(0, W - tipW)) : 0;
  const tipY = hot ? (hot.y <= cy ? 0 : Math.max(0, H - TIP_H)) : 0;

  return (
    <div
      ref={root}
      className="bra"
      data-focus={hot ? "" : undefined}
    >
      <div className="bra-head">
        <div className="bra-titles">
          <span className="bra-title">Topic impact map</span>
          <span className="bra-sub">{brief.title}</span>
        </div>
        {hasRing2 && (
          <div className="bra-seg" role="radiogroup" aria-label="Graph depth">
            {([1, 2] as Hops[]).map((h) => (
              <button
                key={h}
                type="button"
                role="radio"
                aria-checked={effectiveHops === h}
                data-on={effectiveHops === h ? "" : undefined}
                onClick={() => {
                  playTick(0.4);
                  setHops(h);
                  if (h === 1 && hot?.hop === 2) setHoverId(null);
                }}
              >
                {effectiveHops === h && (
                  <motion.span layoutId={`${uid}-thumb`} className="bra-seg-pill" transition={SETTLE} />
                )}
                <span className="bra-seg-label">{h === 1 ? "Near" : "All"}</span>
              </button>
            ))}
          </div>
        )}
      </div>

      <div ref={stage} className="bra-stage">
        <svg
          ref={svg}
          className="bra-graph"
          data-pointer={hoverId ? "" : undefined}
          width={W}
          height={H}
          viewBox={`0 0 ${W} ${H}`}
          role="img"
          aria-label={`Topic map for ${brief.title}: ${counts.live} live beliefs, ${counts.history} history or review items, ${counts.sources} sources`}
          onPointerMove={handleMove}
          onPointerDown={handleClick}
          onPointerLeave={() => setHoverId(null)}
        >
          {/* Concentric guide rings */}
          <motion.circle
            className="bra-guide"
            cx={cx}
            cy={cy}
            r={r1}
            initial={false}
            animate={{ opacity: seen ? 1 : 0 }}
            transition={{ duration: 0.4, ease: "easeOut" }}
          />
          <AnimatePresence>
            {seen && effectiveHops === 2 && (
              <motion.circle
                key="guide-2"
                className="bra-guide"
                cx={cx}
                cy={cy}
                initial={{ r: r1, opacity: 0 }}
                animate={{ r: r2, opacity: 1, transition: { duration: 0.55, ease: OUT, delay: 0.05 } }}
                exit={{ r: r1, opacity: 0, transition: { duration: 0.36, ease: OUT } }}
              />
            )}
          </AnimatePresence>

          {/* Edges: centre -> ring 1 */}
          {layout.ring1.map((node) => (
            <motion.line
              key={`e-${node.id}`}
              className="bra-edge"
              data-live={node.role === "live" ? "" : undefined}
              data-risk={node.role === "history" ? "" : undefined}
              data-on={path.has(node.id) ? "" : undefined}
              x1={cx}
              y1={cy}
              initial={{ x2: cx, y2: cy }}
              animate={seen ? { x2: node.x, y2: node.y } : { x2: cx, y2: cy }}
              transition={{ ...SETTLE, delay: node.index * 0.03 }}
            />
          ))}

          {/* Edges: ring 1 -> ring 2 */}
          <AnimatePresence>
            {seen && effectiveHops === 2 && layout.ring2.map((node) => (
              <motion.line
                key={`e2-${node.id}`}
                className="bra-edge"
                data-live={node.role === "live" ? "" : undefined}
                data-risk={node.role === "history" ? "" : undefined}
                data-source={node.role === "source" ? "" : undefined}
                data-on={path.has(node.id) ? "" : undefined}
                x1={node.px}
                y1={node.py}
                initial={{ x2: node.px, y2: node.py }}
                animate={{
                  x2: node.x,
                  y2: node.y,
                  transition: { duration: 0.4, ease: OUT, delay: 0.1 + node.index * 0.018 },
                }}
                exit={{
                  x2: node.px,
                  y2: node.py,
                  transition: { duration: 0.2, ease: OUT, delay: (layout.ring2.length - 1 - node.index) * 0.01 },
                }}
              />
            ))}
          </AnimatePresence>

          {/* Ring 2 nodes */}
          <AnimatePresence>
            {seen && effectiveHops === 2 && layout.ring2.map((node) => (
              <motion.g
                key={node.id}
                className="bra-n"
                data-id={node.id}
                data-on={path.has(node.id) ? "" : undefined}
                style={roleColorVar(node.role)}
                initial={{ x: node.px, y: node.py, scale: 0, opacity: 0 }}
                animate={{
                  x: node.x,
                  y: node.y,
                  scale: 1,
                  opacity: 1,
                  transition: { duration: 0.4, ease: OUT, delay: 0.1 + node.index * 0.018 },
                }}
                exit={{
                  x: node.px,
                  y: node.py,
                  scale: 0,
                  opacity: 0,
                  transition: { duration: 0.2, ease: OUT, delay: (layout.ring2.length - 1 - node.index) * 0.01 },
                }}
              >
                <g className="bra-dot">
                  {node.role === "source" ? (
                    <rect className="bra-fill" x={-4} y={-4} width={8} height={8} rx={2} />
                  ) : (
                    <>
                      {node.role === "history" && <circle className="bra-risk" r={6.5} />}
                      <circle className="bra-fill" r={3.5} />
                    </>
                  )}
                  <circle className="bra-hit" r={12} />
                </g>
              </motion.g>
            ))}
          </AnimatePresence>

          {/* Ring 1 nodes */}
          {layout.ring1.map((node) => (
            <motion.g
              key={node.id}
              className="bra-n"
              data-id={node.id}
              data-on={path.has(node.id) ? "" : undefined}
              style={roleColorVar(node.role)}
              initial={{ x: cx, y: cy, scale: 0, opacity: 0 }}
              animate={seen ? { x: node.x, y: node.y, scale: 1, opacity: 1 } : { x: cx, y: cy, scale: 0, opacity: 0 }}
              transition={{
                default: { ...SETTLE, delay: node.index * 0.03 },
                scale: { ...LIVELY, delay: node.index * 0.03 },
                opacity: { duration: 0.16, ease: "easeOut", delay: node.index * 0.03 },
              }}
            >
              <g className="bra-dot">
                {node.role === "live" && <circle className="bra-ring" r={8.5} />}
                {node.role === "history" && <circle className="bra-risk" r={8.5} />}
                <circle className="bra-fill" r={4.8} />
                <circle className="bra-hit" r={15} />
              </g>
            </motion.g>
          ))}

          {/* Center hub: crisp emerald-haloed Trove node orb */}
          <g
            className="bra-n bra-core"
            data-id={layout.centre.id}
            data-on={path.has(layout.centre.id) ? "" : undefined}
            style={roleColorVar("core")}
          >
            <motion.g
              className="bra-dot"
              initial={{ scale: 0.6, opacity: 0 }}
              animate={seen ? { scale: 1, opacity: 1 } : { scale: 0.6, opacity: 0 }}
              transition={{ scale: LIVELY, opacity: { duration: 0.16, ease: "easeOut" } }}
              style={{ x: cx, y: cy }}
            >
              <circle className="bra-core-halo" r={20} />
              <circle className="bra-core-inner" r={13} />
              <text className="bra-core-glyph" x={0} y={0.5}>
                {topicMonogram(brief.title)}
              </text>
            </motion.g>
          </g>
        </svg>

        <AnimatePresence>
          {hot && (
            <motion.div
              key="tip"
              className="bra-tip"
              initial={{ opacity: 0, scale: 0.96, x: tipX, y: tipY }}
              animate={{ opacity: 1, scale: 1, x: tipX, y: tipY }}
              exit={{ opacity: 0, scale: 0.96 }}
              transition={{ default: SETTLE, opacity: { duration: 0.15, ease: "easeOut" } }}
              style={{ width: tipW, minHeight: TIP_H }}
            >
              <span className="bra-tip-name">{hot.name}</span>
              <span className="bra-tip-why">{hot.why}</span>
            </motion.div>
          )}
        </AnimatePresence>
      </div>

      <div className="bra-foot">
        <div className="bra-stats">
          <span className="bra-stat">
            <svg className="bra-key" width={12} height={12} viewBox="0 0 12 12" aria-hidden="true">
              <circle className="bra-key-live" cx={6} cy={6} r={4.5} />
              <circle className="bra-key-core-live" cx={6} cy={6} r={2} />
            </svg>
            Live <Fig v={counts.live} />
          </span>
          <span className="bra-stat">
            <svg className="bra-key" width={12} height={12} viewBox="0 0 12 12" aria-hidden="true">
              <circle className="bra-key-risk" cx={6} cy={6} r={4.5} />
              <circle className="bra-key-core-risk" cx={6} cy={6} r={2} />
            </svg>
            History <Fig v={counts.history} />
          </span>
          <span className="bra-stat">
            <svg className="bra-key" width={12} height={12} viewBox="0 0 12 12" aria-hidden="true">
              <rect className="bra-key-source" x={2.5} y={2.5} width={7} height={7} rx={1.8} />
            </svg>
            Sources <Fig v={counts.sources} />
          </span>
        </div>

        {onExploreFullGraph && (
          <button
            type="button"
            className="bra-explore"
            onClick={() => {
              playTick(0.45);
              onExploreFullGraph(selectedNodeId ?? brief.nodeId);
            }}
          >
            Open full graph
            <ArrowUpRight size={12} strokeWidth={2} aria-hidden="true" />
          </button>
        )}
      </div>
    </div>
  );
}
