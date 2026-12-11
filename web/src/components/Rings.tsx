import { useMemo, useState, type CSSProperties } from "react";
import type { GraphSnapshot, NodeType } from "@/lib/api";
import { typeColor } from "@/lib/viz";
import { highlightInk, type ChatHighlights } from "@/lib/graphChatState";
import { playTick } from "@/components/bencho/sounds";
import "./rings.css";

/**
 * Rings: one note at the centre, what it links to on the first ring, and what
 * those link to on the second. Adapted from Bencho's network graph (blast
 * radius): pointing at a node lights its path home, clicking it recentres.
 *
 * The force layout answers "what is the shape of everything"; this answers
 * "what does this one note touch", which is the question most visits ask.
 */

type Placed = {
  id: string;
  title: string;
  type: NodeType;
  depth: 0 | 1 | 2;
  parent: string | null;
  predicate: string | null;
  /** True when the edge points from the parent to this node. */
  outbound: boolean;
  x: number;
  y: number;
  angle: number;
};

const RING1_MAX = 24;
const RING2_MAX = 56;

function pickCentre(snapshot: GraphSnapshot, preferred: string | null): string | null {
  if (preferred && snapshot.nodes.some((node) => node.id === preferred)) return preferred;
  const degree = new Map<string, number>();
  for (const edge of snapshot.edges) {
    if (edge.expiredAt) continue;
    degree.set(edge.fromNodeId, (degree.get(edge.fromNodeId) ?? 0) + 1);
    degree.set(edge.toNodeId, (degree.get(edge.toNodeId) ?? 0) + 1);
  }
  let best: string | null = snapshot.nodes[0]?.id ?? null;
  let most = -1;
  for (const [id, d] of degree) {
    if (d > most) {
      most = d;
      best = id;
    }
  }
  return best;
}

function layout(snapshot: GraphSnapshot, centre: string, width: number, height: number) {
  const byId = new Map(snapshot.nodes.map((node) => [node.id, node]));
  const adjacent = new Map<string, Array<{ id: string; predicate: string; outbound: boolean }>>();
  const add = (from: string, to: string, predicate: string, outbound: boolean) => {
    const list = adjacent.get(from) ?? [];
    list.push({ id: to, predicate, outbound });
    adjacent.set(from, list);
  };
  for (const edge of snapshot.edges) {
    if (edge.expiredAt || edge.fromNodeId === edge.toNodeId) continue;
    add(edge.fromNodeId, edge.toNodeId, edge.predicate, true);
    add(edge.toNodeId, edge.fromNodeId, edge.predicate, false);
  }
  const degreeOf = (id: string) => adjacent.get(id)?.length ?? 0;
  const byWeight = (a: string, b: string) =>
    degreeOf(b) - degreeOf(a) || (byId.get(a)?.title ?? "").localeCompare(byId.get(b)?.title ?? "");

  const seen = new Set([centre]);
  const meta = new Map<string, { parent: string; predicate: string; outbound: boolean }>();
  const ring1: string[] = [];
  for (const next of adjacent.get(centre) ?? []) {
    if (seen.has(next.id) || !byId.has(next.id)) continue;
    seen.add(next.id);
    ring1.push(next.id);
    meta.set(next.id, { parent: centre, predicate: next.predicate, outbound: next.outbound });
  }
  ring1.sort(byWeight);
  const shown1 = ring1.slice(0, RING1_MAX);

  const ring2: string[] = [];
  for (const parent of shown1) {
    const kids: string[] = [];
    for (const next of adjacent.get(parent) ?? []) {
      if (seen.has(next.id) || !byId.has(next.id)) continue;
      seen.add(next.id);
      kids.push(next.id);
      meta.set(next.id, { parent, predicate: next.predicate, outbound: next.outbound });
    }
    kids.sort(byWeight);
    ring2.push(...kids);
  }
  const shown2 = ring2.slice(0, RING2_MAX);

  const cx = width / 2;
  const cy = height / 2;
  const R = Math.max(80, Math.min(width, height) / 2 - 64);
  const r1 = shown2.length ? R * 0.5 : R * 0.62;
  const r2 = R;

  const placed = new Map<string, Placed>();
  const centreNode = byId.get(centre)!;
  placed.set(centre, { id: centre, title: centreNode.title, type: centreNode.type, depth: 0, parent: null, predicate: null, outbound: true, x: cx, y: cy, angle: 0 });

  // A radial tree: each first-ring note owns a slice sized by its children, sits
  // in the middle of it, and its children fan out inside it, so no link has to
  // cross the centre to reach its parent.
  const n1 = shown1.length;
  const shownSet = new Set(shown2);
  const kidsOf = new Map(shown1.map((id) => [id, shown2.filter((kid) => meta.get(kid)!.parent === id)]));
  const weight = (id: string) => Math.max(1, kidsOf.get(id)!.length);
  const total = shown1.reduce((sum, id) => sum + weight(id), 0);
  let cursor = -Math.PI / 2 - (weight(shown1[0] ?? "") / Math.max(1, total)) * Math.PI;
  shown1.forEach((id) => {
    const span = (weight(id) / Math.max(1, total)) * Math.PI * 2;
    const angle = cursor + span / 2;
    const node = byId.get(id)!;
    const m = meta.get(id)!;
    placed.set(id, { id, title: node.title, type: node.type, depth: 1, parent: m.parent, predicate: m.predicate, outbound: m.outbound, x: cx + Math.cos(angle) * r1, y: cy + Math.sin(angle) * r1, angle });
    const kids = kidsOf.get(id)!.filter((kid) => shownSet.has(kid));
    kids.forEach((kid, j) => {
      const a2 = cursor + ((j + 0.5) / kids.length) * span;
      const k = byId.get(kid)!;
      const km = meta.get(kid)!;
      placed.set(kid, { id: kid, title: k.title, type: k.type, depth: 2, parent: km.parent, predicate: km.predicate, outbound: km.outbound, x: cx + Math.cos(a2) * r2, y: cy + Math.sin(a2) * r2, angle: a2 });
    });
    cursor += span;
  });
  const firstSpan = ((weight(shown1[0] ?? "") / Math.max(1, total)) * Math.PI * 2);
  const secondSpan = n1 > 1 ? ((weight(shown1[1]) / Math.max(1, total)) * Math.PI * 2) : firstSpan;

  return {
    placed,
    r1,
    r2: shown2.length ? r2 : null,
    gap: -Math.PI / 2 + (firstSpan / 2 + secondSpan / 2) / 2,
    cx,
    cy,
    hidden1: ring1.length - shown1.length,
    hidden2: ring2.length - shown2.length,
    beyond: snapshot.nodes.length - seen.size,
  };
}

function trunc(text: string, max: number) {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export default function Rings({
  snapshot,
  centreId,
  width,
  height,
  dark,
  highlights,
  externalHoverId,
  onHover,
  onSelect,
}: {
  snapshot: GraphSnapshot;
  centreId: string | null;
  width: number;
  height: number;
  dark: boolean;
  highlights: ChatHighlights;
  /** A node pointed at elsewhere (a citation in the chat). */
  externalHoverId: string | null;
  onHover: (id: string | null) => void;
  onSelect: (id: string) => void;
}) {
  const centre = useMemo(() => pickCentre(snapshot, centreId), [snapshot, centreId]);
  const geo = useMemo(() => (centre ? layout(snapshot, centre, width, height) : null), [snapshot, centre, width, height]);
  const [hover, setHover] = useState<string | null>(null);
  if (!geo || !centre) return null;

  const hot = hover ?? (externalHoverId && geo.placed.has(externalHoverId) ? externalHoverId : null);
  const path = new Set<string>();
  for (let at = hot; at; at = geo.placed.get(at)?.parent ?? null) path.add(at);

  const nodes = [...geo.placed.values()];
  const showAll2 = nodes.filter((node) => node.depth === 2).length <= 18;
  const hotNode = hot ? geo.placed.get(hot) : undefined;
  const parentNode = hotNode?.parent ? geo.placed.get(hotNode.parent) : undefined;

  const enter = (id: string) => {
    setHover(id);
    onHover(id);
  };
  const leave = () => {
    setHover(null);
    onHover(null);
  };

  return (
    <div className="rings" data-dark={dark || undefined} style={{ width, height }}>
      <svg width={width} height={height} role="img" aria-label={`Rings around ${geo.placed.get(centre)!.title}`}>
        <g className="rings-guides" aria-hidden>
          <circle cx={geo.cx} cy={geo.cy} r={geo.r1} />
          {geo.r2 ? <circle cx={geo.cx} cy={geo.cy} r={geo.r2} /> : null}
          {/* Labels sit in the gap between the first two spokes, where no node is. */}
          <text x={geo.cx + Math.cos(geo.gap) * (geo.r1 + 8)} y={geo.cy + Math.sin(geo.gap) * (geo.r1 + 8)}>1 hop</text>
          {geo.r2 ? <text x={geo.cx + Math.cos(geo.gap) * (geo.r2 + 8)} y={geo.cy + Math.sin(geo.gap) * (geo.r2 + 8)}>2 hops</text> : null}
        </g>

        <g className="rings-links">
          {nodes.map((node) => {
            if (!node.parent) return null;
            const p = geo.placed.get(node.parent)!;
            const lit = path.has(node.id) && path.has(p.id);
            const chatCold = highlights && !(highlights.has(node.id) && highlights.has(p.id));
            // Curve second-ring links outward so they fan rather than cross.
            const d =
              node.depth === 1
                ? `M${p.x},${p.y} L${node.x},${node.y}`
                : `M${p.x},${p.y} Q${geo.cx + (p.x - geo.cx) * 1.6},${geo.cy + (p.y - geo.cy) * 1.6} ${node.x},${node.y}`;
            return (
              <path
                key={`${p.id}>${node.id}`}
                d={d}
                className="rings-link"
                data-lit={lit || undefined}
                data-cold={(hot && !lit) || chatCold || undefined}
              />
            );
          })}
        </g>

        <g className="rings-nodes">
          {nodes.map((node) => {
            const r = node.depth === 0 ? 22 : node.depth === 1 ? 11 : 7;
            const chat = highlights?.get(node.id);
            const dim = (hot && !path.has(node.id) && node.depth !== 0) || (highlights && !chat);
            const showLabel = node.depth < 2 || showAll2 || path.has(node.id);
            const cos = Math.cos(node.angle);
            const anchor = node.depth === 0 ? "middle" : cos > 0.25 ? "start" : cos < -0.25 ? "end" : "middle";
            const lx = node.depth === 0 ? 0 : Math.cos(node.angle) * (r + 8);
            const ly = node.depth === 0 ? r + 20 : Math.sin(node.angle) * (r + 8) + 4;
            return (
              <g
                key={node.id}
                className="rings-node"
                data-depth={node.depth}
                data-dim={dim || undefined}
                data-hot={hot === node.id || undefined}
                style={{ transform: `translate(${node.x}px, ${node.y}px)`, "--k": typeColor(node.type, dark) } as CSSProperties}
                tabIndex={0}
                role="button"
                aria-label={`${node.title}, ${node.type}${node.depth ? `, ${node.depth} hop${node.depth > 1 ? "s" : ""} away` : ", centre"}`}
                onPointerEnter={() => enter(node.id)}
                onPointerLeave={leave}
                onFocus={() => enter(node.id)}
                onBlur={leave}
                onClick={() => {
                  if (node.depth === 0) return;
                  playTick(0.45);
                  onSelect(node.id);
                }}
                onKeyDown={(event) => {
                  if ((event.key === "Enter" || event.key === " ") && node.depth !== 0) {
                    event.preventDefault();
                    onSelect(node.id);
                  }
                }}
              >
                {node.depth === 0 ? <circle className="rings-halo" r={r + 10} /> : null}
                {chat ? <circle className="rings-chat" r={r + 4} stroke={highlightInk(chat.state, dark)} /> : null}
                <circle className="rings-dot" r={r} />
                {showLabel ? (
                  <text className="rings-label" x={lx} y={ly} textAnchor={anchor} data-depth={node.depth}>
                    {trunc(node.title, node.depth === 0 ? 40 : node.depth === 1 ? 30 : 26)}
                  </text>
                ) : null}
              </g>
            );
          })}
        </g>
      </svg>

      {hotNode && hotNode.depth > 0 ? (
        <div
          className="rings-card"
          style={{
            left: Math.min(width - 250, Math.max(10, hotNode.x + (hotNode.x > width / 2 ? -250 : 18))),
            top: Math.min(height - 120, Math.max(10, hotNode.y - 20)),
          }}
        >
          <div className="rings-card-type">
            <span className="rings-card-dot" style={{ background: typeColor(hotNode.type, dark) }} />
            {hotNode.type}
            <span className="rings-card-hops">{hotNode.depth} hop{hotNode.depth > 1 ? "s" : ""}</span>
          </div>
          <div className="rings-card-title">{hotNode.title}</div>
          {parentNode ? (
            <div className="rings-card-via">
              {hotNode.outbound ? (
                <>{trunc(parentNode.title, 26)} <b>{hotNode.predicate?.replace(/_/g, " ")}</b> this</>
              ) : (
                <>this <b>{hotNode.predicate?.replace(/_/g, " ")}</b> {trunc(parentNode.title, 26)}</>
              )}
            </div>
          ) : null}
          <div className="rings-card-hint">Click to centre</div>
        </div>
      ) : null}

      {geo.hidden1 + geo.hidden2 + geo.beyond > 0 ? (
        <p className="rings-foot">
          {geo.hidden1 + geo.hidden2 > 0 ? `${geo.hidden1 + geo.hidden2} more nearby not drawn · ` : ""}
          {geo.beyond > 0 ? `${geo.beyond} further than 2 hops` : ""}
        </p>
      ) : null}
    </div>
  );
}
