import { getActiveSpace } from "@/lib/spaceState";

export type NodeType =
  | "entity" | "project" | "pattern" | "domain" | "person" | "infrastructure"
  | "claim" | "decision" | "task" | "question" | "community" | "view";

export type VitalityState = "thriving" | "steady" | "fading" | "contested" | "superseded";

export type VitalityCounts = Record<VitalityState, number>;

export type VitalityAttentionKind =
  | "contradiction"
  | "duplicate"
  | "weak_evidence"
  | "revived_supersession"
  | "missing_evidence"
  | "fading_hub";

export type GraphNode = {
  id: string;
  type: NodeType;
  slug: string;
  title: string;
  summary?: string | null;
  content?: string | null;
  revisionId?: string;
  updatedAt: string;
  accessCount: number;
  lastAccessedAt: string | null;
  degree?: number;
  vitality?: VitalityState;
  metadata?: Record<string, unknown>;
};

export type GraphEdge = {
  id: string;
  fromNodeId: string;
  toNodeId: string;
  predicate: string;
  weight: number;
  recordedAt?: string;
  validFrom?: string | null;
  validUntil?: string | null;
  expiredAt?: string | null;
  invalidatedBy?: string | null;
  invalidationReason?: "superseded" | "invalidated" | "tombstoned" | null;
};

export interface GraphTotals {
  nodes: number;
  edges: number;
  review: number;
  orphans: number;
  byType: Record<string, number>;
}

export type GraphSnapshot = {
  nodes: GraphNode[];
  edges: GraphEdge[];
  /** Present for the team and all scopes: which nodes live in the team's shared space. */
  teamNodeIds?: string[];
  truncated?: boolean;
  totals?: GraphTotals;
};

/** Whose memories a dashboard read shows. Overview takes mine or team; Graph also takes all. */
export type Scope = "mine" | "team" | "all";

export type CountRow = { key: string; count: number };

export interface DotSwarmSeries {
  key: string;
  label: string;
  hint?: string;
  total: number;
  buckets: number[];
}

export interface DotSwarmData {
  axisLabel: string;
  labels: string[];
  series: DotSwarmSeries[];
}

export type LeaderboardEntry = {
  id: string;
  name: string;
  kind: "member" | "agent";
  memoriesSaved: number;
  recalls: number;
  sourcesAdded: number;
  activeDays: number;
  lastActiveAt: string | null;
};

export type Stats = {
  totals: {
    nodes: number;
    edges: number;
    views: number;
    events: number;
    eventsTruncated: boolean;
    ingests: number;
    totalRecalls: number;
  };
  nodeTypes: CountRow[];
  predicates: CountRow[];
  actions: CountRow[];
  eventsPerDay: Array<{ date: string; total: number; writes: number }>;
  /** Memories by the day each was first written — the timeline's own subject. */
  memoriesPerDay: Array<{ date: string; memories: number }>;
  /** Documents dated by domain time — the date each one claims for itself. */
  sourcesPerDay: Array<{ date: string; documents: number }>;
  /** The same documents dated by ingest time — the day Trove received them. */
  sourcesIngestedPerDay: Array<{ date: string; documents: number }>;
  topAccessed: Array<{
    id: string;
    slug: string;
    title: string;
    type: NodeType;
    accessCount: number;
    lastAccessedAt: string | null;
  }>;
  recentEvents: Array<{
    id: string;
    /** Current title or link endpoints in the selected graph, if still visible. */
    title?: string | null;
    action: string;
    entityTable: string;
    entityId: string;
    actorHandle: string | null;
    interfaceId: string | null;
    createdAt: string;
  }>;
  jobs: CountRow[];
  /**
   * The last recall self-test: which notes the graph could not find when asked
   * about them in their own words. Null until the job has run once.
   */
  selfTest: {
    probed: number;
    found: number;
    skipped: number;
    blindSpots: Array<{
      nodeId: string;
      slug: string;
      title: string;
      shadowedBy: Array<{ id: string; title: string }>;
    }>;
    ranAt: string | null;
  } | null;
  lint: {
    /** Counts from the report, before the findings preview is limited to eight. */
    byCode?: CountRow[];
    summary: { nodes: number; edges: number; findings: number; errors: number; warnings: number };
    findings: Array<{ severity: "info" | "warning" | "error"; code: string; message: string }>;
  };
  vitality?: {
    counts: VitalityCounts;
    averageScore: number;
    attention: Array<{
      nodeId: string;
      slug: string;
      title: string;
      kind: VitalityAttentionKind;
      state: VitalityState;
      degree: number;
      message: string;
    }>;
  };
  compositionSwarm?: DotSwarmData;
  vitalitySwarm?: DotSwarmData;
  leaderboard?: LeaderboardEntry[];
};

export type StatsResponse = Stats;

export type SourceSummary = {
  id: string;
  kind: string;
  title: string;
  uri: string | null;
  mimeType?: string | null;
  byteSize?: number | null;
  storageUri?: string | null;
  metadata: Record<string, unknown>;
};

export type GraphSource = {
  id: string;
  kind: string;
  title: string;
  uri?: string | null;
  mimeType?: string | null;
  byteSize?: number | null;
  storageUri?: string | null;
  metadata?: Record<string, unknown>;
};

export type TextUnitEvidence = {
  id: string;
  sourceId: string;
  text: string;
};

export type NodeDetail = {
  node: GraphNode & {
    summary: string | null;
    content: string | null;
    revisionId: string;
    evidence: Array<TextUnitEvidence | GraphSource>;
    annotations: Array<{ id: string; motivation: string; sourceId: string | null; textUnitId: string | null }>;
    sources?: Record<string, SourceSummary>;
  };
  sources?: Record<string, SourceSummary>;
};

// When the user is signed in with Clerk, the App registers a provider that
// yields a fresh session JWT; otherwise we fall back to the stored API key.
let sessionTokenProvider: (() => Promise<string | null>) | null = null;
export function setSessionTokenProvider(provider: (() => Promise<string | null>) | null): void {
  sessionTokenProvider = provider;
}

// Admin "view as user": while set, every request carries the target's Clerk id
// and the API answers with that account's graph and keys. Kept in localStorage
// so the choice survives a reload — switching users reloads the dashboard.
const IMPERSONATE_KEY = "trove_impersonate";

export function getImpersonation(): string | null {
  return window.localStorage.getItem(IMPERSONATE_KEY);
}

export function setImpersonation(clerkUserId: string | null): void {
  if (clerkUserId) window.localStorage.setItem(IMPERSONATE_KEY, clerkUserId);
  else window.localStorage.removeItem(IMPERSONATE_KEY);
}

type AuthHeaderOptions = {
  includeSpace?: boolean;
  spaceOverride?: string | null;
};

async function authHeaders(options: AuthHeaderOptions = {}): Promise<Record<string, string>> {
  const session = sessionTokenProvider ? await sessionTokenProvider().catch(() => null) : null;
  const token = session ?? window.localStorage.getItem("trove_token");
  const impersonate = getImpersonation();
  const includeSpace = options.includeSpace !== false;
  const space = includeSpace
    ? (options.spaceOverride !== undefined ? options.spaceOverride : getActiveSpace())
    : null;
  return {
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(impersonate ? { "X-Trove-Impersonate": impersonate } : {}),
    ...(space ? { "X-Trove-Space": space } : {}),
  };
}

/**
 * A failed request that still knows what the server said.
 *
 * The status is the difference between "you are not signed in yet" and "that
 * was refused", and callers that recover from one must not recover from the
 * other. Losing it to a formatted string is how a 401 came to be treated as a
 * rejected impersonation.
 */
export class HttpError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(path: string, status: number, message?: string, code?: string) {
    super(message ?? `${path} failed: ${status}`);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
  }
}

async function readHttpError(path: string, response: Response): Promise<HttpError> {
  const raw = await response.text().catch(() => "");
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as { message?: unknown; error?: unknown };
      const message = typeof parsed.message === "string" && parsed.message.trim()
        ? parsed.message.trim()
        : typeof parsed.error === "string" && parsed.error.trim()
          ? parsed.error.trim()
          : undefined;
      const code = typeof parsed.error === "string" ? parsed.error : undefined;
      return new HttpError(path, response.status, message, code);
    } catch {
      // Non-JSON error body; keep status-based message.
    }
  }
  return new HttpError(path, response.status);
}

type GetJsonOptions = {
  signal?: AbortSignal;
  includeSpace?: boolean;
  spaceOverride?: string | null;
};

async function getJson<T>(path: string, optionsOrSignal?: AbortSignal | GetJsonOptions): Promise<T> {
  const options: GetJsonOptions =
    optionsOrSignal && "aborted" in optionsOrSignal
      ? { signal: optionsOrSignal }
      : (optionsOrSignal ?? {});
  const response = await fetch(path, {
    headers: await authHeaders({
      includeSpace: options.includeSpace,
      spaceOverride: options.spaceOverride,
    }),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  if (!response.ok) {
    throw await readHttpError(path, response);
  }
  return response.json() as Promise<T>;
}

async function sendJson<T>(
  path: string,
  options: {
    method?: string;
    body?: unknown;
    signal?: AbortSignal;
    includeSpace?: boolean;
    spaceOverride?: string | null;
  } = {},
): Promise<T> {
  const response = await fetch(path, {
    method: options.method ?? "POST",
    headers: {
      ...(options.body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(await authHeaders({
        includeSpace: options.includeSpace,
        spaceOverride: options.spaceOverride,
      })),
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  if (!response.ok) {
    throw await readHttpError(path, response);
  }
  return response.json() as Promise<T>;
}

const scoped = (path: string, scope: Scope) => (scope === "mine" ? path : `${path}?scope=${scope}`);
export const fetchStats = (
  scope: Exclude<Scope, "all"> = "mine",
  space?: string | null,
): Promise<Stats> =>
  getJson<Stats>(
    scoped("/v1/stats", scope),
    space !== undefined ? { spaceOverride: space } : undefined,
  );

/** A companion skill's markdown, frontmatter stripped. Public route; no auth. */
export async function fetchSkillBody(name: string): Promise<string> {
  const response = await fetch(`/skills/${name}.md`);
  if (!response.ok) throw new Error(`/skills/${name}.md failed: ${response.status}`);
  const raw = await response.text();
  return raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").trim();
}
export type FetchGraphOptions = {
  limit?: number;
  focus?: string | null;
  space?: string | null;
};

export function fetchGraph(scope: Scope = "mine", opts?: FetchGraphOptions): Promise<GraphSnapshot> {
  const params = new URLSearchParams();
  if (scope !== "mine") params.set("scope", scope);
  if (opts?.limit !== undefined) params.set("limit", String(opts.limit));
  if (opts?.focus) params.set("focus", opts.focus);
  const qs = params.toString();
  return getJson<GraphSnapshot>(
    qs ? `/v1/graph?${qs}` : "/v1/graph",
    opts?.space !== undefined ? { spaceOverride: opts.space } : undefined,
  );
}

export type GraphSearchResponse = {
  nodes: GraphNode[];
  teamNodeIds?: string[];
};

export function searchGraphNodes(
  q: string,
  scope: Scope = "mine",
  limit = 12,
  signal?: AbortSignal,
): Promise<GraphSearchResponse> {
  const params = new URLSearchParams();
  params.set("q", q);
  if (scope !== "mine") params.set("scope", scope);
  if (limit !== undefined) params.set("limit", String(limit));
  return getJson<GraphSearchResponse>(`/v1/graph/search?${params.toString()}`, signal);
}

export type ExpandGraphParams = {
  scope?: Scope;
  focus?: string;
  ids?: string[];
  depth?: 1 | 2;
  limit?: number;
};

export type GraphExpandResponse = {
  nodes: GraphNode[];
  edges: GraphEdge[];
  teamNodeIds?: string[];
};

export function expandGraphNodes(
  params: ExpandGraphParams,
  signal?: AbortSignal,
): Promise<GraphExpandResponse> {
  return sendJson<GraphExpandResponse>("/v1/graph/expand", { body: params, signal });
}

// ---- Living memory: morning briefing, topic briefs, live event stream ----

export type MorningBriefing = {
  headline: string;
  since: string;
  windowHours: number;
  generatedAt: string;
  activity: {
    newMemories: number;
    updatedMemories: number;
    newSources: number;
    supersessions: number;
    recalls: number;
  };
  vitality: VitalityCounts;
  attention: Array<{
    nodeId: string;
    slug: string;
    title: string;
    kind: VitalityAttentionKind;
    message: string;
  }>;
  topics: Array<{
    nodeId: string;
    slug: string;
    title: string;
    type: NodeType;
    nodeCount: number;
    vitality: VitalityState;
    updatedAt: string;
  }>;
};

export interface TopicBriefVisualNode {
  nodeId: string;
  label: string;
  relation: string;
  summary: string;
  kind: "core" | "changed" | "review";
}

export interface TopicBriefChange {
  before: string;
  after: string;
}

export interface TopicBriefKeyPoint {
  title: string;
  detail: string;
  nodeId?: string;
}

export type TopicBriefDigest = {
  tldr: string;
  current: Array<{
    nodeId: string;
    slug: string;
    title: string;
    takeaway: string;
    cited: boolean;
    updatedAt: string;
  }>;
  changed: Array<{
    title: string;
    replacedBy?: string;
  }>;
  issues: Array<{
    title: string;
    label: string;
  }>;
  sources: Array<{
    sourceId: string;
    title: string;
  }>;
  simpleSummary?: string;
  keyPoints?: TopicBriefKeyPoint[];
  visualNodes?: TopicBriefVisualNode[];
  beforeAfter?: TopicBriefChange[];
};

export type TopicBrief = {
  nodeId: string;
  slug: string;
  title: string;
  type: NodeType;
  vitality: VitalityState;
  vitalityScore: number;
  vitalityReason: string;
  updatedAt: string;
  compiledAt: string;
  cached: boolean;
  sourceFingerprint: string;
  markdown: string;
  digest?: TopicBriefDigest;
  activeBeliefs: Array<{
    nodeId: string;
    slug: string;
    title: string;
    type: NodeType;
    predicate: string;
    direction: "inbound" | "outbound";
    summary: string | null;
    vitality: VitalityState;
    updatedAt: string;
  }>;
  supersededBeliefs: Array<{
    nodeId: string;
    slug: string;
    title: string;
    type: NodeType;
    predicate: string;
    direction: "inbound" | "outbound";
    summary: string | null;
    vitality: VitalityState;
    updatedAt: string;
    supersededBy?: { nodeId: string; slug: string; title: string };
  }>;
  citations: Array<{
    sourceId: string;
    title: string;
    kind: string;
    uri: string | null;
    excerpt: string;
  }>;
  openQuestions: Array<{
    nodeId: string;
    slug: string;
    title: string;
    kind: string;
    message: string;
  }>;
};

export type LiveEvent = {
  type: "remember" | "capture" | "ingest" | "update" | "link" | "forget" | "recall";
  ownerId: string | null;
  actorId: string | null;
  nodeIds: string[];
  title?: string;
  count?: number;
  at: string;
};

export const fetchBriefing = (scope: Exclude<Scope, "all"> = "mine"): Promise<MorningBriefing> =>
  getJson<MorningBriefing>(scoped("/v1/briefing", scope));

export const fetchTopicBrief = (slug: string, scope: Exclude<Scope, "all"> = "mine"): Promise<TopicBrief> =>
  getJson<TopicBrief>(scoped(`/v1/briefs/${encodeURIComponent(slug)}`, scope));

export const fetchLeaderboard = (
  scope: Exclude<Scope, "all"> = "mine",
): Promise<{ scope: Exclude<Scope, "all">; days: number; entries: LeaderboardEntry[] }> =>
  getJson(scoped("/v1/leaderboard", scope));

/**
 * Subscribe to the live SSE event stream using fetch + authHeaders (EventSource
 * cannot send Authorization or X-Trove-Impersonate headers). Resolves cleanly
 * when the stream ends or `signal` aborts.
 */
export async function streamLiveEvents(
  onEvent: (event: LiveEvent) => void,
  signal: AbortSignal,
  options: { scope?: Scope; space?: string | null; onConnect?: () => void } = {},
): Promise<void> {
  const params = new URLSearchParams();
  const scope = options.scope ?? "mine";
  if (scope !== "mine") params.set("scope", scope);
  const space = options.space !== undefined ? options.space : getActiveSpace();
  if (space) params.set("space", space);
  const qs = params.toString();
  const url = qs ? `/v1/events/stream?${qs}` : "/v1/events/stream";
  const response = await fetch(url, {
    method: "GET",
    headers: {
      Accept: "text/event-stream",
      ...(await authHeaders({ includeSpace: true, spaceOverride: space })),
    },
    signal,
  });
  if (!response.ok || !response.body) {
    throw new HttpError(url, response.status);
  }
  options.onConnect?.();
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let split = buffer.indexOf("\n\n");
      while (split >= 0) {
        const frame = buffer.slice(0, split).trim();
        buffer = buffer.slice(split + 2);
        if (frame.startsWith("data:")) {
          try {
            const parsed = JSON.parse(frame.slice(5).trim()) as LiveEvent;
            onEvent(parsed);
          } catch {
            // Ignore malformed keepalive or partial frames.
          }
        }
        split = buffer.indexOf("\n\n");
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

export type SourceDocument = {
  id: string;
  kind: string;
  title: string;
  uri: string | null;
  createdAt: string;
  contentText: string;
  metadata?: Record<string, unknown>;
  storageUri?: string | null;
  mimeType?: string | null;
  byteSize?: number | null;
};

export type SourceAsset = {
  sourceId: string;
  title: string;
  mimeType: string;
  byteSize: number | null;
  url: string;
  expiresInSeconds: number;
};

export type LogicalDocument = {
  uri: string;
  title: string;
  contentText: string;
  segmentCount: number;
};

export async function fetchDocument(uri: string): Promise<LogicalDocument> {
  const body = await sendJson<{ document: LogicalDocument }>("/v1/document", { body: { uri } });
  return body.document;
}

export async function fetchSource(sourceId: string): Promise<SourceDocument> {
  const body = await sendJson<{ source: SourceDocument }>("/v1/source", { body: { sourceId } });
  return body.source;
}

export const fetchSourceAsset = (sourceId: string): Promise<SourceAsset> =>
  getJson<SourceAsset>(`/v1/sources/${encodeURIComponent(sourceId)}/asset`);

export async function fetchNode(nodeId: string): Promise<NodeDetail> {
  return sendJson<NodeDetail>("/v1/read", { body: { nodeId } });
}

// ---- Graph chat (streamed retrieval) ----
//
// The wire protocol of POST /v1/graph-chat (src/graphChat.ts). Every event is
// something retrieval really did, in the order it did it — the graph view
// lights nodes straight from these, so nothing here may be invented, reordered
// or replayed on a timer.

export type ChatNodeRef = {
  id: string;
  slug: string;
  title: string;
  type: NodeType;
};

export type ChatPackAtom = ChatNodeRef & {
  hops: number;
  score: number;
  tokens: number;
  provenance: "citation" | "agent_inference";
  summary: string | null;
};

export type GraphChatEvent =
  | { type: "start"; query: string; elapsedMs: number }
  | { type: "seeds"; arm: "lexical" | "semantic" | "grep"; nodes: ChatNodeRef[]; elapsedMs: number }
  | { type: "fused"; nodes: ChatNodeRef[]; elapsedMs: number }
  | { type: "expand"; seedNodeId: string; nodes: Array<ChatNodeRef & { hops: number }>; elapsedMs: number }
  | { type: "rank"; reranked: boolean; total: number; nodes: Array<{ id: string; score: number }>; elapsedMs: number }
  | {
    type: "pack";
    atoms: ChatPackAtom[];
    tokenBudget: number;
    spentTokens: number;
    truncated: boolean;
    elapsedMs: number;
  }
  | { type: "answer_start"; model: string | null; elapsedMs: number }
  | { type: "token"; text: string; elapsedMs: number }
  | { type: "notice"; code: "model_not_configured" | "no_results"; message: string; elapsedMs: number }
  | { type: "error"; code: "recall_failed" | "model_failed"; message: string; elapsedMs: number }
  | {
    type: "done";
    finish: "ok" | "no_model" | "no_results" | "error";
    citations: Array<{ nodeId: string | null; sourceId: string | null; textUnitId: string | null }>;
    citedNodeIds: string[];
    sources?: Record<string, SourceSummary>;
    answer: string;
    elapsedMs: number;
  };

export type GraphChatHistoryMessage = {
  role: "user" | "assistant";
  content: string;
};

/**
 * Ask the graph, and yield the retrieval as the server performs it.
 *
 * EventSource can neither POST nor carry an Authorization header, so this
 * reads the SSE frames off a fetch body itself. Aborting `signal` cancels the
 * reader, which is what tells the server to abort the model call.
 */
export type LimitMetric = "notes" | "import_bytes" | "recalls" | "chats";

export type PlanLimitPayload = {
  code: "plan_limit";
  plan: string;
  metric: LimitMetric;
  used: number;
  limit: number;
  resetsAt?: string;
  message: string;
};

/** Typed 402 plan-limit error so UI surfaces can render structured recovery actions. */
export class PlanLimitClientError extends Error {
  readonly code = "plan_limit" as const;
  readonly plan: string;
  readonly metric: LimitMetric;
  readonly used: number;
  readonly limit: number;
  readonly resetsAt?: string;

  constructor(payload: PlanLimitPayload) {
    super(payload.message);
    this.name = "PlanLimitClientError";
    this.plan = payload.plan;
    this.metric = payload.metric;
    this.used = payload.used;
    this.limit = payload.limit;
    if (payload.resetsAt) this.resetsAt = payload.resetsAt;
  }
}

function parsePlanLimitError(status: number, rawBody: string, fallbackMessage: string): PlanLimitClientError | null {
  if (status !== 402) return null;
  try {
    const parsed = JSON.parse(rawBody) as {
      error?: unknown;
      message?: unknown;
      plan?: unknown;
      metric?: unknown;
      used?: unknown;
      limit?: unknown;
      resetsAt?: unknown;
    };
    if (parsed.error !== "plan_limit") return null;
    const metric = parsed.metric;
    const validMetric: LimitMetric =
      metric === "notes" || metric === "import_bytes" || metric === "recalls" || metric === "chats"
        ? metric
        : "chats";
    const payload: PlanLimitPayload = {
      code: "plan_limit",
      plan: typeof parsed.plan === "string" ? parsed.plan : "free",
      metric: validMetric,
      used: typeof parsed.used === "number" ? parsed.used : 0,
      limit: typeof parsed.limit === "number" ? parsed.limit : 0,
      message: typeof parsed.message === "string" ? parsed.message : fallbackMessage,
      ...(typeof parsed.resetsAt === "string" ? { resetsAt: parsed.resetsAt } : {}),
    };
    return new PlanLimitClientError(payload);
  } catch {
    return null;
  }
}

export type StreamGraphChatOptions = {
  metadata?: Record<string, unknown> | null;
};

export async function* streamGraphChat(
  query: string,
  signal: AbortSignal,
  history: GraphChatHistoryMessage[] = [],
  options?: StreamGraphChatOptions,
): AsyncGenerator<GraphChatEvent> {
  const hasMetadata = Boolean(options?.metadata && Object.keys(options.metadata).length > 0);
  const payload: {
    query: string;
    history?: GraphChatHistoryMessage[];
    metadata?: Record<string, unknown>;
  } = {
    query,
    ...(history.length > 0 ? { history } : {}),
    ...(hasMetadata && options?.metadata ? { metadata: options.metadata } : {}),
  };
  const response = await fetch("/v1/graph-chat", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(await authHeaders()) },
    body: JSON.stringify(payload),
    signal,
  });
  if (!response.ok || !response.body) {
    const detail = await response.text().catch(() => "");
    let message = `Graph chat failed (${response.status}).`;
    const planLimit = parsePlanLimitError(response.status, detail, message);
    if (planLimit) throw planLimit;
    try {
      const parsed = JSON.parse(detail) as { message?: string; error?: string };
      message = parsed.message ?? parsed.error ?? message;
    } catch {
      // A non-JSON body (a proxy's error page) keeps the generic message.
    }
    throw new Error(message);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let split = buffer.indexOf("\n\n");
      while (split >= 0) {
        const frame = buffer.slice(0, split);
        buffer = buffer.slice(split + 2);
        // `: keepalive` comment frames only exist to stop a proxy closing an
        // idle stream; they carry nothing.
        if (frame.startsWith("data:")) {
          yield JSON.parse(frame.slice(5).trim()) as GraphChatEvent;
        }
        split = buffer.indexOf("\n\n");
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

// ---- Identity, API keys, admin ----

export type Identity = {
  userId: string;
  clerkUserId: string;
  email: string | null;
  role: "admin" | "member";
  status: "waitlisted" | "active" | "suspended";
};

export type Me = {
  actorId: string;
  mode: "disabled" | "token" | "api_key" | "clerk";
  scopes: string[];
  /** Always the signed-in human, even while viewing as someone else. */
  identity: Identity | null;
  /** The account being viewed, when an admin is impersonating. */
  impersonating: Identity | null;
  /** The active team has a shared space this caller can read. */
  hasTeam?: boolean;
  /** Clerk organization of the active team; null in a personal tenant. */
  teamOrgId?: string | null;
  /** Caller has admin privileges (Clerk admin, graph:admin service token, or disabled auth). */
  isAdmin?: boolean;
  /** Caller can manage isolated orgs, graphs, and space-pinned API keys. */
  canManageOrgs?: boolean;
  /** Isolated graph slug (`<org>/<graph>`) when pinned or active. */
  spaceSlug?: string | null;
  /** Non-null when authenticated with a space-pinned `trove_*` API key. */
  pinnedSpaceId?: string | null;
};

export type ApiKeySummary = {
  id: string;
  name: string;
  keyPrefix: string;
  scopes: string[];
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
  secret: string | null;
};

export type AppUser = {
  id: string;
  clerkUserId: string;
  email: string | null;
  displayName: string | null;
  role: "admin" | "member";
  status: "waitlisted" | "active" | "suspended";
  createdAt: string;
  approvedAt: string | null;
};

/**
 * `/v1/me` answers for everyone, waitlisted included, so a failure while a
 * "view as" header is attached indicts the header — and leaves the dashboard
 * with no identity, hence no banner and no way back. Drop it and reload as
 * yourself rather than wedging the session behind a devtools-only fix.
 */
export const IMPERSONATION_BOUNCE_KEY = "trove_impersonate_error";

export async function fetchMe(): Promise<Me> {
  try {
    return await getJson<Me>("/v1/me", { includeSpace: false });
  } catch (cause) {
    const target = getImpersonation();
    // ONLY a 403. Every way the server can refuse an impersonation is a 403 —
    // insufficient_scope, unknown_user, inactive_user — while a 401 means the
    // request carried no session at all, which is not the impersonation's
    // fault and must not be blamed on it.
    //
    // That distinction is the whole bug this guard exists for. The dashboard
    // probes /v1/me once at mount to learn the server's auth mode, and that
    // probe runs BEFORE Clerk has restored the session, so it 401s on every
    // load — while still carrying the impersonate header out of localStorage.
    // Bouncing on it meant: pick an account, reload, the probe 401s, the choice
    // is cleared as though it had been rejected, reload again, and you are
    // yourself. Switching accounts appeared to do nothing at all.
    if (target && cause instanceof HttpError && cause.status === 403) {
      // Leave a note across the reload. Without one this recovery is silent
      // and indistinguishable from "the switcher did nothing": the page
      // reloads, you are still yourself, and nothing says why.
      window.sessionStorage.setItem(
        IMPERSONATION_BOUNCE_KEY,
        `Could not view as ${target}: ${cause instanceof Error ? cause.message : "the request failed"}.`,
      );
      setImpersonation(null);
      window.location.reload();
    }
    throw cause;
  }
}

/** Read and clear the note above, for the one render after the bounce. */
export function takeImpersonationBounce(): string | null {
  const message = window.sessionStorage.getItem(IMPERSONATION_BOUNCE_KEY);
  if (message) window.sessionStorage.removeItem(IMPERSONATION_BOUNCE_KEY);
  return message;
}
export type ServiceTokenSummary = { actorId: string; scopes: string[]; tokenPreview: string; token: string };
export const fetchKeys = (): Promise<{ keys: ApiKeySummary[]; serviceTokens?: ServiceTokenSummary[] }> =>
  getJson<{ keys: ApiKeySummary[]; serviceTokens?: ServiceTokenSummary[] }>("/v1/keys");
export const createKey = (name: string, scopes: string[]): Promise<{ key: ApiKeySummary; secret: string }> =>
  sendJson("/v1/keys", { body: { name, scopes } });
export const revokeKey = (id: string): Promise<{ revoked: boolean }> =>
  sendJson(`/v1/keys/${id}`, { method: "DELETE" });
export const fetchUsers = (): Promise<{ users: AppUser[] }> => getJson<{ users: AppUser[] }>("/v1/admin/users");
export const approveUser = (clerkUserId: string): Promise<{ user: AppUser }> =>
  sendJson("/v1/admin/users/approve", { body: { clerkUserId } });

/** Let a waitlisted email in: approves an existing account, or sends an invite. */
export const inviteFromWaitlist = (
  email: string,
): Promise<{ result: "approved" | "invited" | "already_active" }> =>
  sendJson("/v1/admin/waitlist/invite", { body: { email } });

export const setUserStatus = (clerkUserId: string, status: AppUser["status"]): Promise<{ user: AppUser }> =>
  sendJson("/v1/admin/users/status", { body: { clerkUserId, status } });

// ---- plans and billing (src/billing.ts) ---------------------------------------

export type PlanSummary = {
  id: "free" | "pro";
  name: string;
  noteLimit: number | null;
  importBytesLimit: number | null;
  monthlyRecallLimit: number | null;
  monthlyChatLimit: number | null;
  storageBytesLimit: number | null;
  maxFileBytes: number | null;
  monthlyMediaIngestLimit: number | null;
  priceUsdMonthly: number;
  priceUsdYearly: number;
};

export type BillingInterval = "monthly" | "yearly";

export type BillingState =
  | { enabled: false; plans: PlanSummary[] }
  | {
      enabled: true;
      plan: "free" | "pro";
      status: string;
      founding: boolean;
      foundingFreeActive: boolean;
      foundingEndsAt: string | null;
      foundingPriceUsdMonthly: number;
      hasAnnualCheckout: boolean;
      usage: {
        notes: number;
        limit: number | null;
        importedBytes: number;
        importBytesLimit: number | null;
        storageBytes: number;
        storageBytesLimit: number | null;
        recalls: number;
        recallLimit: number | null;
        chats: number;
        chatLimit: number | null;
        mediaIngests: number;
        mediaIngestLimit: number | null;
        periodYm: string;
        recallsResetAt: string;
      };
      currentPeriodEnd: string | null;
      cancelAtPeriodEnd: boolean;
      canManage: boolean;
      plans: PlanSummary[];
    };

export const fetchBilling = (): Promise<BillingState> => getJson<BillingState>("/v1/billing");
export const startCheckout = (interval?: BillingInterval): Promise<{ url: string }> =>
  sendJson<{ url: string }>("/v1/billing/checkout", interval ? { body: { interval } } : undefined);
export const openBillingPortal = (): Promise<{ url: string }> => sendJson<{ url: string }>("/v1/billing/portal");

export type AdminBillingPlansResponse = {
  enabled?: boolean;
  plans: PlanSummary[];
  foundingEndsAt?: string;
  foundingPriceUsdMonthly?: number;
};

export type PlanPatch = {
  name?: string;
  noteLimit?: number | null;
  importBytesLimit?: number | null;
  monthlyRecallLimit?: number | null;
  monthlyChatLimit?: number | null;
  storageBytesLimit?: number | null;
  maxFileBytes?: number | null;
  monthlyMediaIngestLimit?: number | null;
  priceUsdMonthly?: number;
  priceUsdYearly?: number;
};

export const fetchAdminBillingPlans = (): Promise<AdminBillingPlansResponse> =>
  getJson<AdminBillingPlansResponse>("/v1/admin/billing/plans");

export const updateAdminBillingPlan = (
  planId: "free" | "pro",
  patch: PlanPatch,
): Promise<{ plan: PlanSummary }> =>
  sendJson<{ plan: PlanSummary }>(`/v1/admin/billing/plans/${planId}`, { method: "PUT", body: patch });

// ---- personal-space quota cleanup (src/cleanup.ts) ---------------------------

export type CleanupNoteCategory = "superseded" | "duplicate" | "unused";

export type CleanupNoteCandidate = {
  nodeId: string;
  slug: string;
  title: string;
  category: CleanupNoteCategory;
  reason: string;
  updatedAt: string;
  accessCount: number;
};

export type CleanupSourceCandidate = {
  sourceId: string;
  title: string;
  bytes: number;
  createdAt: string;
  citedByCount: number;
};

export type CleanupCandidates = {
  notes: CleanupNoteCandidate[];
  sources: CleanupSourceCandidate[];
  totals: {
    liveNotes: number;
    importedBytes: number;
  };
};

export const BILLING_UPDATED_EVENT = "trove:billing-updated";

export function notifyBillingUpdated(): void {
  window.dispatchEvent(new CustomEvent(BILLING_UPDATED_EVENT));
}

export const fetchCleanupCandidates = (): Promise<CleanupCandidates> =>
  getJson<CleanupCandidates>("/v1/cleanup/candidates");

export const retireCleanupNotes = (
  nodeIds: string[],
  reason?: string,
): Promise<{ retired: number; skipped: number }> =>
  sendJson<{ retired: number; skipped: number }>("/v1/cleanup/retire-notes", {
    body: reason ? { nodeIds, reason } : { nodeIds },
  });

export const deleteCleanupSources = (
  sourceIds: string[],
): Promise<{ deleted: number; freedBytes: number }> =>
  sendJson<{ deleted: number; freedBytes: number }>("/v1/cleanup/delete-sources", {
    body: { sourceIds },
  });

// ---- Immutable recall receipts & causal replay (src/receipts.ts) --------------

export type RecallOutcomeStatus = "pending" | "helped" | "mixed" | "misled";

export type RecallReceiptSummary = {
  id: string;
  ownerId: string;
  actorId: string | null;
  query: string;
  asOf: string;
  scope: string;
  tokenBudget: number | null;
  atomIds: string[];
  revisionIds: Record<string, string>;
  edgeIds: string[];
  scores: Record<string, number>;
  outcomeStatus: RecallOutcomeStatus;
  createdAt: string;
};

export type RecallReplaySupersededAtom = {
  nodeId: string;
  slug: string;
  title: string;
  replacedByTitle?: string;
  replacedByNodeId?: string;
};

export type RecallReplayRevisedAtom = {
  nodeId: string;
  slug: string;
  title: string;
  thenRevisionId: string;
  nowRevisionId: string;
};

export type RecallReplay = {
  receipt: RecallReceiptSummary;
  nodes: GraphNode[];
  edges: GraphEdge[];
  supersededNow: RecallReplaySupersededAtom[];
  revisedSince?: RecallReplayRevisedAtom[];
};

export function fetchRecallReceipt(id: string, signal?: AbortSignal): Promise<RecallReplay> {
  return getJson<RecallReplay>(`/v1/receipts/${encodeURIComponent(id)}`, signal);
}

// ---- Isolated organizations, graphs, space-pinned keys & document upload ----

export type OrgStatus = "active" | "suspended";

export type SpaceKeyScope = "graph:read" | "graph:write" | "graph:export";

export type OrgRecord = {
  id: string;
  slug: string;
  name: string;
  status: OrgStatus;
  metadata: Record<string, unknown>;
  createdAt: string;
  graphCount?: number;
};

export type GraphSpaceRecord = {
  id: string;
  tenantId: string;
  orgSlug: string;
  slug: string;
  name: string;
  status: OrgStatus;
  metadata: Record<string, unknown>;
  createdAt: string;
  nodeCount?: number;
  sourceCount?: number;
  keyCount?: number;
};

export type SpaceKeyRecord = {
  id: string;
  tenantId: string;
  spaceId: string;
  orgSlug: string;
  graphSlug: string;
  name: string;
  keyPrefix: string;
  scopes: string[];
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
};

export type UploadSourceResult = {
  source: SourceDocument;
  textUnits: Array<{ id: string; sourceId: string; text: string; ordinal?: number }>;
  extraction: string;
  document: {
    format: string;
    mimeType: string;
    method: string;
    pageCount?: number;
    slideCount?: number;
    sheetCount?: number;
  } | null;
  suggestedHubs?: unknown[];
};

export type UploadSummary = {
  title: string;
  chars: number;
  units: number;
  detail: string | null;
};

export function formatUploadSummary(result: UploadSourceResult): UploadSummary {
  const unitChars = result.textUnits.reduce((sum, unit) => sum + unit.text.length, 0);
  const chars = result.source.contentText?.length || unitChars;
  const parts: string[] = [];
  if (result.document?.format) {
    parts.push(result.document.format.toUpperCase());
  } else if (result.source.kind) {
    parts.push(result.source.kind.toUpperCase());
  }
  if (typeof result.document?.pageCount === "number") {
    parts.push(
      `${result.document.pageCount} ${result.document.pageCount === 1 ? "page" : "pages"}`,
    );
  }
  if (typeof result.document?.slideCount === "number") {
    parts.push(
      `${result.document.slideCount} ${result.document.slideCount === 1 ? "slide" : "slides"}`,
    );
  }
  if (typeof result.document?.sheetCount === "number") {
    parts.push(
      `${result.document.sheetCount} ${result.document.sheetCount === 1 ? "sheet" : "sheets"}`,
    );
  }
  return {
    title: result.source.title,
    chars,
    units: result.textUnits.length,
    detail: parts.length > 0 ? parts.join(" · ") : null,
  };
}

export const ADMIN_ORGS_UPDATED_EVENT = "trove:admin-orgs-updated";

export function notifyAdminOrgsUpdated(): void {
  window.dispatchEvent(new CustomEvent(ADMIN_ORGS_UPDATED_EVENT));
}

export const fetchAdminOrgs = (): Promise<{ orgs: OrgRecord[] }> =>
  getJson<{ orgs: OrgRecord[] }>("/v1/admin/orgs", { includeSpace: false });

export const createAdminOrg = (input: {
  slug: string;
  name: string;
  metadata?: Record<string, unknown>;
}): Promise<{ org: OrgRecord }> =>
  sendJson<{ org: OrgRecord }>("/v1/admin/orgs", { body: input, includeSpace: false });

export const fetchAdminOrg = (
  orgSlug: string,
): Promise<{ org: OrgRecord; graphs: GraphSpaceRecord[] }> =>
  getJson<{ org: OrgRecord; graphs: GraphSpaceRecord[] }>(
    `/v1/admin/orgs/${encodeURIComponent(orgSlug)}`,
    { includeSpace: false },
  );

export const updateAdminOrg = (
  orgSlug: string,
  patch: { name?: string; metadata?: Record<string, unknown>; status?: OrgStatus },
): Promise<{ org: OrgRecord }> =>
  sendJson<{ org: OrgRecord }>(`/v1/admin/orgs/${encodeURIComponent(orgSlug)}`, {
    method: "PATCH",
    body: patch,
    includeSpace: false,
  });

export const deleteAdminOrg = (
  orgSlug: string,
): Promise<{ deleted: true; purgedSpaces: number; deletedBlobs: number }> =>
  sendJson<{ deleted: true; purgedSpaces: number; deletedBlobs: number }>(
    `/v1/admin/orgs/${encodeURIComponent(orgSlug)}`,
    { method: "DELETE", includeSpace: false },
  );

export const fetchAdminGraphs = (
  orgSlug: string,
): Promise<{ graphs: GraphSpaceRecord[] }> =>
  getJson<{ graphs: GraphSpaceRecord[] }>(
    `/v1/admin/orgs/${encodeURIComponent(orgSlug)}/graphs`,
    { includeSpace: false },
  );

export const createAdminGraph = (
  orgSlug: string,
  input: { slug: string; name?: string; metadata?: Record<string, unknown> },
): Promise<{ graph: GraphSpaceRecord }> =>
  sendJson<{ graph: GraphSpaceRecord }>(
    `/v1/admin/orgs/${encodeURIComponent(orgSlug)}/graphs`,
    { body: input, includeSpace: false },
  );

export const updateAdminGraph = (
  orgSlug: string,
  graphSlug: string,
  patch: { name?: string; metadata?: Record<string, unknown>; status?: OrgStatus },
): Promise<{ graph: GraphSpaceRecord }> =>
  sendJson<{ graph: GraphSpaceRecord }>(
    `/v1/admin/orgs/${encodeURIComponent(orgSlug)}/graphs/${encodeURIComponent(graphSlug)}`,
    { method: "PATCH", body: patch, includeSpace: false },
  );

export const wipeAdminGraph = (
  orgSlug: string,
  graphSlug: string,
): Promise<{ wiped: true; deletedBlobs: number }> =>
  sendJson<{ wiped: true; deletedBlobs: number }>(
    `/v1/admin/orgs/${encodeURIComponent(orgSlug)}/graphs/${encodeURIComponent(graphSlug)}/wipe`,
    { method: "POST", includeSpace: false },
  );

export const deleteAdminGraph = (
  orgSlug: string,
  graphSlug: string,
): Promise<{ deleted: true; deletedBlobs: number }> =>
  sendJson<{ deleted: true; deletedBlobs: number }>(
    `/v1/admin/orgs/${encodeURIComponent(orgSlug)}/graphs/${encodeURIComponent(graphSlug)}`,
    { method: "DELETE", includeSpace: false },
  );

export const fetchAdminGraphKeys = (
  orgSlug: string,
  graphSlug: string,
): Promise<{ keys: SpaceKeyRecord[] }> =>
  getJson<{ keys: SpaceKeyRecord[] }>(
    `/v1/admin/orgs/${encodeURIComponent(orgSlug)}/graphs/${encodeURIComponent(graphSlug)}/keys`,
    { includeSpace: false },
  );

export const createAdminGraphKey = (
  orgSlug: string,
  graphSlug: string,
  input: { name: string; scopes?: SpaceKeyScope[] },
): Promise<{ key: string; record: SpaceKeyRecord }> =>
  sendJson<{ key: string; record: SpaceKeyRecord }>(
    `/v1/admin/orgs/${encodeURIComponent(orgSlug)}/graphs/${encodeURIComponent(graphSlug)}/keys`,
    { body: input, includeSpace: false },
  );

export const revokeAdminGraphKey = (
  orgSlug: string,
  graphSlug: string,
  keyId: string,
): Promise<{ revoked: true }> =>
  sendJson<{ revoked: true }>(
    `/v1/admin/orgs/${encodeURIComponent(orgSlug)}/graphs/${encodeURIComponent(graphSlug)}/keys/${encodeURIComponent(keyId)}`,
    { method: "DELETE", includeSpace: false },
  );

/**
 * Direct multipart upload to `POST /v1/sources/upload`.
 * Attaches `X-Trove-Space` for `targetSpace` (or the active space when omitted).
 */
export async function uploadSourceFile(
  file: File,
  opts: {
    title?: string;
    uri?: string;
    caption?: string;
    metadata?: Record<string, unknown>;
  } = {},
  targetSpace?: string | null,
): Promise<UploadSourceResult> {
  const form = new FormData();
  form.append("file", file);
  if (opts.title?.trim()) form.append("title", opts.title.trim());
  if (opts.uri?.trim()) form.append("uri", opts.uri.trim());
  if (opts.caption?.trim()) form.append("caption", opts.caption.trim());
  if (opts.metadata !== undefined) form.append("metadata", JSON.stringify(opts.metadata));

  const response = await fetch("/v1/sources/upload", {
    method: "POST",
    headers: await authHeaders({
      includeSpace: true,
      ...(targetSpace !== undefined ? { spaceOverride: targetSpace } : {}),
    }),
    body: form,
  });
  if (!response.ok) {
    throw await readHttpError("/v1/sources/upload", response);
  }
  return response.json() as Promise<UploadSourceResult>;
}

// ---- Settings Danger Zone (reset memory & delete account) --------------------

export type ResetMemoryResponse = {
  reset: true;
  deletedNodes: number;
  deletedEdges: number;
  deletedSources: number;
  deletedViews: number;
  deletedEvents: number;
};

export type DeleteAccountResponse = {
  deleted: true;
  clerkDeleted: boolean;
  subscriptionCancelled: boolean;
  deletedNodes: number;
  deletedEdges: number;
  deletedSources: number;
};

/** Personal space stats ignoring any active admin org/graph selection. */
export const fetchPersonalStats = (): Promise<Stats> =>
  getJson<Stats>("/v1/stats", { includeSpace: false });

export const resetMemory = (confirmation: string): Promise<ResetMemoryResponse> =>
  sendJson<ResetMemoryResponse>("/v1/me/reset-memory", {
    body: { confirmation },
    includeSpace: false,
  });

export const deleteAccount = (confirmation: string): Promise<DeleteAccountResponse> =>
  sendJson<DeleteAccountResponse>("/v1/me/delete-account", {
    body: { confirmation },
    includeSpace: false,
  });

