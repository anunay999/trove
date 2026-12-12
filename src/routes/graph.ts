import { Hono } from "hono";
import { z } from "zod";
import { operationContextFromAuth, type AuthContext, type TroveScope } from "../auth.js";
import { eventFeedInputSchema } from "../contracts.js";
import {
  selectSkeletonNodeIds,
  type GraphSkeletonEdge,
  type GraphSkeletonNode,
  type GraphSkeletonResult,
  type GraphStore,
  type GraphTotals,
} from "../graphCore.js";
import { createLiveEventStreamResponse } from "../liveEvents.js";
import { classifyGraphVitality } from "../vitality.js";

export type GraphRouteDeps = {
  store: GraphStore;
  authorizeRequest: (headers: Headers, scopes: TroveScope[]) => Promise<AuthContext | Response>;
};

/**
 * The space a dashboard read looks at. "team" swaps the owner for the team's
 * shared space, so every own-space read below reads that space unchanged; the
 * caller's membership was already checked when their spaces were resolved.
 */
export function dashboardScope(auth: AuthContext, scope: string | undefined, allowed: string[]) {
  const own = operationContextFromAuth(auth);
  const choice = scope ?? "mine";
  if (!allowed.includes(choice)) {
    return Response.json({ error: "invalid_scope", message: `scope must be one of ${allowed.join(", ")}.` }, { status: 400 });
  }
  if (choice === "mine") return { choice, own, team: null };
  const teamSpace = auth.sharedOwnerIds?.[0];
  if (!teamSpace) return Response.json({ error: "no_team", message: "You are not in a team." }, { status: 404 });
  return { choice, own, team: { ...own, ownerId: teamSpace, sharedOwnerIds: [] } };
}

const graphExpandInputSchema = z.object({
  scope: z.enum(["mine", "team", "all"]).optional(),
  focus: z.string().trim().min(1).optional(),
  ids: z.array(z.string().trim().min(1)).max(200).optional(),
  depth: z.union([z.literal(1), z.literal(2)]).optional(),
  limit: z.number().int().min(1).max(300).optional(),
});

function parsePositiveIntQuery(raw: string | undefined, min: number, max: number): number | null | "invalid" {
  if (raw === undefined || raw === "") return null;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed <= 0) return "invalid";
  return Math.max(min, Math.min(max, parsed));
}

function mergeGraphTotals(a: GraphTotals, b: GraphTotals): GraphTotals {
  const byType: Record<string, number> = { ...a.byType };
  for (const [key, count] of Object.entries(b.byType)) {
    byType[key] = (byType[key] ?? 0) + count;
  }
  return {
    nodes: a.nodes + b.nodes,
    edges: a.edges + b.edges,
    review: a.review + b.review,
    orphans: a.orphans + b.orphans,
    byType,
  };
}

function mergeSkeletonResults(
  mine: GraphSkeletonResult,
  team: GraphSkeletonResult,
  limit: number,
  focus?: string,
): GraphSkeletonResult & { teamNodeIds: string[] } {
  const totals = mergeGraphTotals(mine.totals, team.totals);
  const nodeById = new Map<string, GraphSkeletonNode>();
  const teamIds = new Set<string>();
  for (const node of mine.nodes) nodeById.set(node.id, node);
  for (const node of team.nodes) {
    teamIds.add(node.id);
    if (!nodeById.has(node.id)) nodeById.set(node.id, node);
  }
  const edgeById = new Map<string, GraphSkeletonEdge>();
  for (const edge of [...mine.edges, ...team.edges]) {
    if (!edgeById.has(edge.id)) edgeById.set(edge.id, edge);
  }

  const allNodes = [...nodeById.values()];
  const allEdges = [...edgeById.values()];
  let keptNodes = allNodes;
  if (allNodes.length > limit) {
    const focusNode = focus
      ? allNodes.find((node) => node.id === focus || node.slug === focus)
      : undefined;
    const selectedIds = selectSkeletonNodeIds({
      nodes: allNodes.map((node) => ({
        id: node.id,
        degree: node.degree,
        accessCount: node.accessCount,
        updatedAt: node.updatedAt,
        isReview:
          node.type !== "view" &&
          (node.vitality === "fading" || node.vitality === "contested" || node.vitality === "superseded"),
      })),
      edges: allEdges,
      limit,
      focusId: focusNode?.id ?? null,
      totalNodes: totals.nodes,
    });
    keptNodes = selectedIds
      .map((id) => nodeById.get(id))
      .filter((node): node is GraphSkeletonNode => node !== undefined);
  }

  const keptSet = new Set(keptNodes.map((node) => node.id));
  const keptEdges = allEdges.filter(
    (edge) => keptSet.has(edge.fromNodeId) && keptSet.has(edge.toNodeId),
  );
  const teamNodeIds = keptNodes.filter((node) => teamIds.has(node.id)).map((node) => node.id);

  return {
    nodes: keptNodes,
    edges: keptEdges,
    teamNodeIds,
    truncated: keptNodes.length < totals.nodes,
    totals,
  };
}

function searchMatchRank(node: GraphSkeletonNode, qLower: string): number {
  const titleLower = node.title.toLowerCase();
  const slugLower = node.slug.toLowerCase();
  if (titleLower === qLower || slugLower === qLower) return 0;
  if (titleLower.startsWith(qLower) || slugLower.startsWith(qLower)) return 1;
  return 2;
}

export function createGraphRouter(deps: GraphRouteDeps): Hono {
  const { store, authorizeRequest } = deps;
  const router = new Hono();

  router.get("/v1/graph", async (context) => {
    const auth = await authorizeRequest(context.req.raw.headers, ["graph:read"]);
    if (auth instanceof Response) return auth;
    const scope = dashboardScope(auth, context.req.query("scope"), ["mine", "team", "all"]);
    if (scope instanceof Response) return scope;

    const parsedLimit = parsePositiveIntQuery(context.req.query("limit"), 1, 1000);
    if (parsedLimit === "invalid") {
      return context.json({ error: "invalid_input", message: "limit must be a positive integer." }, 400);
    }

    // Fast skeleton mode: bounded payload, exact global totals & degrees, zero store.lint(), zero node_revision join.
    if (parsedLimit !== null) {
      const focus = context.req.query("focus")?.trim() || undefined;
      const skeletonOpts = { limit: parsedLimit, ...(focus ? { focus } : {}) };
      if (!scope.team) {
        const skeleton = await store.graphSkeleton(scope.own, skeletonOpts);
        return context.json(skeleton);
      }
      if (scope.choice === "team") {
        const skeleton = await store.graphSkeleton(scope.team, skeletonOpts);
        return context.json({
          ...skeleton,
          teamNodeIds: skeleton.nodes.map((node) => node.id),
        });
      }
      const [mine, team] = await Promise.all([
        store.graphSkeleton(scope.own, skeletonOpts),
        store.graphSkeleton(scope.team, skeletonOpts),
      ]);
      return context.json(mergeSkeletonResults(mine, team, parsedLimit, focus));
    }

    // Legacy full-export path (when `limit` is omitted) — backwards-compatible with existing callers.
    // Omit unused views even on legacy exports so graph_view isn't queried unnecessarily.
    const exportOpts = {
      includeContent: context.req.query("include") === "content",
      includeViews: false,
    };
    if (!scope.team) {
      const [snapshot, lintReport] = await Promise.all([
        store.exportGraph(scope.own, exportOpts),
        store.lint(scope.own),
      ]);
      const { byNodeId } = classifyGraphVitality(snapshot.nodes, snapshot.edges, lintReport.findings);
      return context.json({
        ...snapshot,
        nodes: snapshot.nodes.map((node) => ({
          ...node,
          vitality: byNodeId.get(node.id)?.state ?? "steady",
        })),
      });
    }
    if (scope.choice === "team") {
      const [team, lintReport] = await Promise.all([
        store.exportGraph(scope.team, exportOpts),
        store.lint(scope.team),
      ]);
      const { byNodeId } = classifyGraphVitality(team.nodes, team.edges, lintReport.findings);
      return context.json({
        ...team,
        nodes: team.nodes.map((node) => ({
          ...node,
          vitality: byNodeId.get(node.id)?.state ?? "steady",
        })),
        teamNodeIds: team.nodes.map((node) => node.id),
      });
    }
    // Each edge lives in one space; a private one may point at a team memory, and the union holds both ends.
    const [mine, team, mineLint, teamLint] = await Promise.all([
      store.exportGraph(scope.own, exportOpts),
      store.exportGraph(scope.team, exportOpts),
      store.lint(scope.own),
      store.lint(scope.team),
    ]);
    const combinedNodes = [...mine.nodes, ...team.nodes];
    const combinedEdges = [...mine.edges, ...team.edges];
    const { byNodeId } = classifyGraphVitality(combinedNodes, combinedEdges, [...mineLint.findings, ...teamLint.findings]);
    const teamNodeIds = team.nodes.map((node) => node.id);
    return context.json({
      nodes: combinedNodes.map((node) => ({
        ...node,
        vitality: byNodeId.get(node.id)?.state ?? "steady",
      })),
      edges: combinedEdges,
      views: mine.views,
      teamNodeIds,
    });
  });

  router.get("/v1/graph/search", async (context) => {
    const auth = await authorizeRequest(context.req.raw.headers, ["graph:read"]);
    if (auth instanceof Response) return auth;
    const scope = dashboardScope(auth, context.req.query("scope"), ["mine", "team", "all"]);
    if (scope instanceof Response) return scope;

    const parsedLimit = parsePositiveIntQuery(context.req.query("limit"), 1, 50);
    if (parsedLimit === "invalid") {
      return context.json({ error: "invalid_input", message: "limit must be a positive integer." }, 400);
    }
    const limit = parsedLimit ?? 12;
    const q = (context.req.query("q") ?? "").trim();
    if (q.length < 2) {
      return context.json({
        nodes: [],
        ...(scope.choice === "mine" ? {} : { teamNodeIds: [] }),
      });
    }

    if (!scope.team) {
      const nodes = await store.searchGraphStubs(scope.own, { q, limit });
      return context.json({ nodes });
    }
    if (scope.choice === "team") {
      const nodes = await store.searchGraphStubs(scope.team, { q, limit });
      return context.json({ nodes, teamNodeIds: nodes.map((node) => node.id) });
    }

    const [mineNodes, teamNodes] = await Promise.all([
      store.searchGraphStubs(scope.own, { q, limit }),
      store.searchGraphStubs(scope.team, { q, limit }),
    ]);
    const byId = new Map<string, GraphSkeletonNode>();
    const teamIds = new Set<string>();
    for (const node of mineNodes) byId.set(node.id, node);
    for (const node of teamNodes) {
      teamIds.add(node.id);
      if (!byId.has(node.id)) byId.set(node.id, node);
    }
    const qLower = q.toLowerCase();
    const merged = [...byId.values()]
      .sort(
        (a, b) =>
          searchMatchRank(a, qLower) - searchMatchRank(b, qLower) ||
          b.degree - a.degree ||
          b.accessCount - a.accessCount ||
          b.updatedAt.localeCompare(a.updatedAt) ||
          a.id.localeCompare(b.id),
      )
      .slice(0, limit);
    const teamNodeIds = merged.filter((node) => teamIds.has(node.id)).map((node) => node.id);
    return context.json({ nodes: merged, teamNodeIds });
  });

  router.post("/v1/graph/expand", async (context) => {
    const auth = await authorizeRequest(context.req.raw.headers, ["graph:read"]);
    if (auth instanceof Response) return auth;
    const rawBody = await context.req.json().catch(() => ({}));
    const body = graphExpandInputSchema.parse(rawBody);
    const scope = dashboardScope(auth, body.scope ?? context.req.query("scope"), ["mine", "team", "all"]);
    if (scope instanceof Response) return scope;

    const limit = body.limit ?? 80;
    const expandOpts = {
      ...(body.focus ? { focus: body.focus } : {}),
      ...(body.ids ? { ids: body.ids } : {}),
      ...(body.depth !== undefined ? { depth: body.depth } : {}),
      limit,
    };

    if (!scope.team) {
      const expanded = await store.expandGraph(scope.own, expandOpts);
      return context.json(expanded);
    }
    if (scope.choice === "team") {
      const expanded = await store.expandGraph(scope.team, expandOpts);
      return context.json({
        ...expanded,
        teamNodeIds: expanded.nodes.map((node) => node.id),
      });
    }

    const [mine, team] = await Promise.all([
      store.expandGraph(scope.own, expandOpts),
      store.expandGraph(scope.team, expandOpts),
    ]);
    const nodeById = new Map<string, GraphSkeletonNode>();
    const teamIds = new Set<string>();
    for (const node of mine.nodes) nodeById.set(node.id, node);
    for (const node of team.nodes) {
      teamIds.add(node.id);
      if (!nodeById.has(node.id)) nodeById.set(node.id, node);
    }

    const seedRefs = new Set<string>([
      ...(body.focus ? [body.focus] : []),
      ...(body.ids ?? []),
    ]);
    const allNodes = [...nodeById.values()];
    let keptNodes = allNodes;
    if (allNodes.length > limit) {
      const seeds = allNodes.filter((node) => seedRefs.has(node.id) || seedRefs.has(node.slug));
      const seedIdSet = new Set(seeds.map((node) => node.id));
      const rest = allNodes
        .filter((node) => !seedIdSet.has(node.id))
        .sort(
          (a, b) =>
            b.degree - a.degree ||
            b.accessCount - a.accessCount ||
            b.updatedAt.localeCompare(a.updatedAt) ||
            a.id.localeCompare(b.id),
        );
      keptNodes = [...seeds, ...rest].slice(0, limit);
    }

    const keptSet = new Set(keptNodes.map((node) => node.id));
    const edgeById = new Map<string, GraphSkeletonEdge>();
    for (const edge of [...mine.edges, ...team.edges]) {
      if (keptSet.has(edge.fromNodeId) && keptSet.has(edge.toNodeId) && !edgeById.has(edge.id)) {
        edgeById.set(edge.id, edge);
      }
    }
    const teamNodeIds = keptNodes.filter((node) => teamIds.has(node.id)).map((node) => node.id);
    return context.json({
      nodes: keptNodes,
      edges: [...edgeById.values()],
      teamNodeIds,
    });
  });

  router.get("/v1/timeline", async (context) => {
    const auth = await authorizeRequest(context.req.raw.headers, ["graph:read"]);
    if (auth instanceof Response) return auth;
    return context.json({ events: await store.timeline(operationContextFromAuth(auth)) });
  });

  router.get("/v1/events", async (context) => {
    const auth = await authorizeRequest(context.req.raw.headers, ["graph:read"]);
    if (auth instanceof Response) return auth;
    const input = eventFeedInputSchema.parse({
      afterCursor: context.req.query("afterCursor") || undefined,
      limit: context.req.query("limit") ? Number(context.req.query("limit")) : undefined,
    });
    return context.json(await store.events(input, operationContextFromAuth(auth)));
  });

  // Live breathing event stream (SSE). Skipped by compressMiddleware so frames
  // flush immediately; cleans up listeners and keepalive timer on disconnect.
  router.get("/v1/events/stream", async (context) => {
    const auth = await authorizeRequest(context.req.raw.headers, ["graph:read"]);
    if (auth instanceof Response) return auth;
    const scope = dashboardScope(auth, context.req.query("scope"), ["mine", "team", "all"]);
    if (scope instanceof Response) return scope;
    const ownerIds: Array<string | null> =
      !scope.team
        ? [scope.own.ownerId ?? null]
        : scope.choice === "team"
          ? [scope.team.ownerId ?? null]
          : [scope.own.ownerId ?? null, scope.team.ownerId ?? null];
    const lastEventId = context.req.header("last-event-id") ?? context.req.query("lastEventId") ?? null;
    return createLiveEventStreamResponse(ownerIds, context.req.raw.signal, { lastEventId });
  });

  return router;
}
