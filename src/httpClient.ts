import type { AuthIdentity, TroveScope } from "./auth.js";
import type {
  CaptureInput,
  CreateViewInput,
  DeleteViewInput,
  EnqueueJobInput,
  EventFeedInput,
  GraphView,
  ListJobsInput,
  ListViewsInput,
  ReadViewInput,
  RunJobInput,
  SearchInput,
} from "./contracts.js";
import type { GraphEventFeed, GraphJob, GraphLintReport, GraphViewSnapshot, SearchResult } from "./graphCore.js";
import type { ObsidianVaultExport } from "./obsidianExport.js";
import type {
  CreateGraphInput,
  CreateOrgInput,
  CreateSpaceKeyInput,
  GraphSpaceRecord,
  OrgRecord,
  SpaceKeyRecord,
  UpdateGraphInput,
  UpdateOrgInput,
  UpsertGraphInput,
  UpsertOrgInput,
} from "./orgStore.js";

export type TroveHttpClientOptions = {
  baseUrl: string;
  token?: string;
  interfaceId?: string;
  space?: string;
  org?: string;
};

export type MeResponse = {
  actorId: string;
  mode: "disabled" | "token" | "api_key" | "clerk" | "oauth";
  scopes: TroveScope[];
  identity: AuthIdentity | null;
  tenantId: string | null;
  hasTeam: boolean;
  teamOrgId: string | null;
  spaceSlug: string | null;
  pinnedSpaceId: string | null;
  impersonating: AuthIdentity | null;
  isAdmin: boolean;
  canManageOrgs: boolean;
};

export type UploadFileInput = {
  filename: string;
  bytes: Uint8Array;
  mimeType?: string;
  title?: string;
  uri?: string;
  caption?: string;
  metadata?: Record<string, unknown>;
};

export type UploadFileResult = {
  source: Record<string, unknown>;
  textUnits: Array<Record<string, unknown>>;
  suggestedHubs?: unknown[];
  extraction: string;
  document: {
    format: string;
    mimeType: string;
    method: string;
    pageCount?: number;
    slideCount?: number;
    sheetCount?: number;
  } | null;
};

export class TroveHttpClient {
  private readonly baseUrl: string;
  private readonly token: string | undefined;
  private readonly interfaceId: string;
  private readonly space: string | undefined;
  private readonly org: string | undefined;

  constructor(options: TroveHttpClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.token = options.token;
    this.interfaceId = options.interfaceId ?? "cli";
    this.space = options.space?.trim() || undefined;
    this.org = options.org?.trim() || undefined;
  }

  ready(): Promise<{ ok: boolean; service: string; store: string }> {
    return this.request("GET", "/ready", undefined, { includeSpace: false });
  }

  me(): Promise<MeResponse> {
    return this.request("GET", "/v1/me", undefined, { includeSpace: false });
  }

  search(input: SearchInput): Promise<SearchResult> {
    return this.request("POST", "/v1/search", input);
  }

  capture(input: CaptureInput): Promise<{ node: unknown }> {
    return this.request("POST", "/v1/capture", input);
  }

  lint(): Promise<GraphLintReport> {
    return this.request("GET", "/v1/lint");
  }

  events(input: Partial<EventFeedInput> = {}): Promise<GraphEventFeed> {
    const params = new URLSearchParams();
    if (input.afterCursor) params.set("afterCursor", input.afterCursor);
    if (input.limit) params.set("limit", String(input.limit));
    const suffix = params.size > 0 ? `?${params.toString()}` : "";
    return this.request("GET", `/v1/events${suffix}`);
  }

  jobs(input: Partial<ListJobsInput> = {}): Promise<{ jobs: GraphJob[] }> {
    const params = new URLSearchParams();
    if (input.status) params.set("status", input.status);
    if (input.kind) params.set("kind", input.kind);
    if (input.limit) params.set("limit", String(input.limit));
    const suffix = params.size > 0 ? `?${params.toString()}` : "";
    return this.request("GET", `/v1/jobs${suffix}`);
  }

  views(input: Partial<ListViewsInput> = {}): Promise<{ views: GraphView[] }> {
    const params = new URLSearchParams();
    if (input.query) params.set("query", input.query);
    if (input.limit) params.set("limit", String(input.limit));
    const suffix = params.size > 0 ? `?${params.toString()}` : "";
    return this.request("GET", `/v1/views${suffix}`);
  }

  createView(input: CreateViewInput): Promise<{ view: GraphViewSnapshot }> {
    return this.request("POST", "/v1/views", input);
  }

  readView(input: ReadViewInput): Promise<{ view: GraphViewSnapshot }> {
    return this.request("POST", "/v1/views/read", input);
  }

  deleteView(input: DeleteViewInput): Promise<{ deleted: boolean; view: GraphView | null }> {
    return this.request("POST", "/v1/views/delete", input);
  }

  enqueueJob(input: EnqueueJobInput): Promise<{ job: GraphJob }> {
    return this.request("POST", "/v1/jobs", input);
  }

  runJob(input: RunJobInput = {}): Promise<{ job: GraphJob | null; message?: string }> {
    return this.request("POST", "/v1/jobs/run", input);
  }

  memoryIndex(): Promise<{ text: string; nodes: number; edges: number; truncated: boolean }> {
    return this.request("GET", "/v1/index");
  }

  exportObsidian(): Promise<ObsidianVaultExport> {
    return this.request("GET", "/v1/export/obsidian");
  }

  // ---- Organizations --------------------------------------------------------

  listOrgs(): Promise<{ orgs: OrgRecord[] }> {
    return this.request("GET", "/v1/admin/orgs", undefined, { includeSpace: false });
  }

  createOrg(input: CreateOrgInput): Promise<{ org: OrgRecord }> {
    return this.request("POST", "/v1/admin/orgs", input, { includeSpace: false });
  }

  upsertOrg(slug: string, input: UpsertOrgInput): Promise<{ org: OrgRecord; created: boolean }> {
    return this.request("PUT", `/v1/admin/orgs/${encodeURIComponent(slug)}`, input, { includeSpace: false });
  }

  getOrg(slug: string): Promise<{ org: OrgRecord; graphs: GraphSpaceRecord[] }> {
    return this.request("GET", `/v1/admin/orgs/${encodeURIComponent(slug)}`, undefined, { includeSpace: false });
  }

  updateOrg(slug: string, input: UpdateOrgInput): Promise<{ org: OrgRecord }> {
    return this.request("PATCH", `/v1/admin/orgs/${encodeURIComponent(slug)}`, input, { includeSpace: false });
  }

  deleteOrg(slug: string): Promise<{ deleted: boolean; purgedSpaces: number; deletedBlobs: number }> {
    return this.request("DELETE", `/v1/admin/orgs/${encodeURIComponent(slug)}`, undefined, { includeSpace: false });
  }

  // ---- Graphs ---------------------------------------------------------------

  listGraphs(org: string): Promise<{ graphs: GraphSpaceRecord[] }> {
    return this.request("GET", `/v1/admin/orgs/${encodeURIComponent(org)}/graphs`, undefined, { includeSpace: false });
  }

  createGraph(org: string, input: CreateGraphInput): Promise<{ graph: GraphSpaceRecord }> {
    return this.request("POST", `/v1/admin/orgs/${encodeURIComponent(org)}/graphs`, input, { includeSpace: false });
  }

  upsertGraph(
    org: string,
    graph: string,
    input: UpsertGraphInput = {},
  ): Promise<{ graph: GraphSpaceRecord; created: boolean }> {
    return this.request(
      "PUT",
      `/v1/admin/orgs/${encodeURIComponent(org)}/graphs/${encodeURIComponent(graph)}`,
      input,
      { includeSpace: false },
    );
  }

  getGraph(org: string, graph: string): Promise<{ graph: GraphSpaceRecord }> {
    return this.request(
      "GET",
      `/v1/admin/orgs/${encodeURIComponent(org)}/graphs/${encodeURIComponent(graph)}`,
      undefined,
      { includeSpace: false },
    );
  }

  updateGraph(org: string, graph: string, input: UpdateGraphInput): Promise<{ graph: GraphSpaceRecord }> {
    return this.request(
      "PATCH",
      `/v1/admin/orgs/${encodeURIComponent(org)}/graphs/${encodeURIComponent(graph)}`,
      input,
      { includeSpace: false },
    );
  }

  wipeGraph(org: string, graph: string): Promise<{ wiped: boolean; deletedBlobs: number }> {
    return this.request(
      "POST",
      `/v1/admin/orgs/${encodeURIComponent(org)}/graphs/${encodeURIComponent(graph)}/wipe`,
      undefined,
      { includeSpace: false },
    );
  }

  deleteGraph(org: string, graph: string): Promise<{ deleted: boolean; deletedBlobs: number }> {
    return this.request(
      "DELETE",
      `/v1/admin/orgs/${encodeURIComponent(org)}/graphs/${encodeURIComponent(graph)}`,
      undefined,
      { includeSpace: false },
    );
  }

  // ---- Space-pinned API keys ------------------------------------------------

  listSpaceKeys(org: string, graph: string): Promise<{ keys: SpaceKeyRecord[] }> {
    return this.request(
      "GET",
      `/v1/admin/orgs/${encodeURIComponent(org)}/graphs/${encodeURIComponent(graph)}/keys`,
      undefined,
      { includeSpace: false },
    );
  }

  createSpaceKey(
    org: string,
    graph: string,
    input: CreateSpaceKeyInput,
  ): Promise<{ key: string; record: SpaceKeyRecord }> {
    return this.request(
      "POST",
      `/v1/admin/orgs/${encodeURIComponent(org)}/graphs/${encodeURIComponent(graph)}/keys`,
      input,
      { includeSpace: false },
    );
  }

  revokeSpaceKey(org: string, graph: string, keyId: string): Promise<{ revoked: boolean }> {
    return this.request(
      "DELETE",
      `/v1/admin/orgs/${encodeURIComponent(org)}/graphs/${encodeURIComponent(graph)}/keys/${encodeURIComponent(keyId)}`,
      undefined,
      { includeSpace: false },
    );
  }

  // ---- Direct multipart upload ----------------------------------------------

  async uploadFile(input: UploadFileInput): Promise<UploadFileResult> {
    const form = new FormData();
    const file = new File([Uint8Array.from(input.bytes)], input.filename, {
      type: input.mimeType ?? "application/octet-stream",
    });
    form.append("file", file, input.filename);
    if (input.title !== undefined) form.append("title", input.title);
    if (input.uri !== undefined) form.append("uri", input.uri);
    if (input.caption !== undefined) form.append("caption", input.caption);
    if (input.metadata !== undefined) form.append("metadata", JSON.stringify(input.metadata));

    const headers: Record<string, string> = {
      ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
      "x-trove-interface": this.interfaceId,
      ...(this.space ? { "x-trove-space": this.space } : {}),
      ...(this.org ? { "x-trove-org": this.org } : {}),
    };

    const response = await fetch(`${this.baseUrl}/v1/sources/upload`, {
      method: "POST",
      headers,
      body: form,
    });

    if (!response.ok) {
      throw new Error(`POST /v1/sources/upload failed with ${response.status}: ${await response.text()}`);
    }

    return await response.json() as UploadFileResult;
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    options: { includeSpace?: boolean } = {},
  ): Promise<T> {
    const includeSpace = options.includeSpace ?? (
      path !== "/ready"
      && path !== "/v1/me"
      && !path.startsWith("/v1/admin/orgs")
    );
    const headers: Record<string, string> = {
      ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
      "content-type": "application/json",
      "x-trove-interface": this.interfaceId,
      ...(includeSpace && this.space ? { "x-trove-space": this.space } : {}),
      ...(includeSpace && this.org ? { "x-trove-org": this.org } : {}),
    };
    const init: RequestInit = {
      method,
      headers,
    };
    if (body !== undefined) init.body = JSON.stringify(body);

    const response = await fetch(`${this.baseUrl}${path}`, init);

    if (!response.ok) {
      throw new Error(`${method} ${path} failed with ${response.status}: ${await response.text()}`);
    }

    return await response.json() as T;
  }
}
