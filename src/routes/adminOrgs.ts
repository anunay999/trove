import { Hono, type Context as HonoContext } from "hono";
import {
  requireAdminCaller,
  type AuthContext,
  type TroveScope,
} from "../auth.js";
import {
  deleteObject,
  parseStorageUri,
  type BlobStoreConfig,
} from "../blobStore.js";
import type { GraphStore } from "../graphCore.js";
import {
  normalizeNamespacePath,
  normalizeNamespaceSchema,
  OrgConflictError,
  OrgNotFoundError,
  OrgValidationError,
  SpaceSuspendedError,
  type NamespaceSchema,
  type OrgStatus,
  type OrgStore,
} from "../orgStore.js";

export type AdminOrgsRouteDeps = {
  orgStore: OrgStore | null;
  store: GraphStore;
  blobConfig: BlobStoreConfig | null;
  authorizeRequest: (headers: Headers, scopes: TroveScope[]) => Promise<AuthContext | Response>;
};

async function readJsonObject(
  context: HonoContext,
  options: { allowEmpty?: boolean } = {},
): Promise<Record<string, unknown>> {
  const text = await context.req.text();
  if (!text.trim()) {
    if (options.allowEmpty) return {};
    throw new OrgValidationError("Request body must be a JSON object.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new OrgValidationError("Request body must be valid JSON.");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new OrgValidationError("Request body must be a JSON object.");
  }
  return parsed as Record<string, unknown>;
}

async function deleteBlobsBestEffort(
  blobConfig: BlobStoreConfig | null,
  storageUris: string[],
): Promise<number> {
  if (!blobConfig || storageUris.length === 0) return 0;
  let deleted = 0;
  for (const uri of storageUris) {
    const parsed = parseStorageUri(uri);
    if (!parsed) continue;
    try {
      await deleteObject({ ...blobConfig, bucket: parsed.bucket }, parsed.key);
      deleted += 1;
    } catch {
      // Best-effort cleanup: database rows have already been purged.
    }
  }
  return deleted;
}

async function withOrgErrors(
  context: HonoContext,
  run: () => Promise<Response>,
): Promise<Response> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof OrgValidationError) {
      return context.json({ error: error.code, message: error.message }, 400);
    }
    if (error instanceof OrgNotFoundError) {
      return context.json({ error: error.code, message: error.message }, 404);
    }
    if (error instanceof OrgConflictError) {
      return context.json({ error: error.code, message: error.message }, 409);
    }
    if (error instanceof SpaceSuspendedError) {
      return context.json({ error: error.code, message: error.message }, 403);
    }
    throw error;
  }
}

function resolveOrgNamespacePath(orgSlug: string, rawPath: unknown): string {
  if (typeof rawPath !== "string" || !rawPath.trim()) {
    throw new OrgValidationError("path must be a non-empty string.");
  }
  const stripped = rawPath.trim().replace(/^\/+|\/+$/g, "");
  if (!stripped) {
    throw new OrgValidationError("path must include at least one segment under the organization.");
  }
  const parts = stripped.split("/");
  if (parts[0] === orgSlug) {
    return normalizeNamespacePath(parts.join("/"));
  }
  return normalizeNamespacePath(`${orgSlug}/${parts.join("/")}`);
}

function parseOptionalNamespaceSchema(raw: unknown): NamespaceSchema | null | undefined {
  if (raw === undefined) return undefined;
  return normalizeNamespaceSchema(raw);
}

export function createAdminOrgsRouter(deps: AdminOrgsRouteDeps): Hono {
  const { orgStore, store, blobConfig, authorizeRequest } = deps;
  const router = new Hono();

  async function requireAdminOrgStore(context: HonoContext): Promise<OrgStore | Response> {
    const auth = await authorizeRequest(context.req.raw.headers, []);
    if (auth instanceof Response) return auth;
    const denied = requireAdminCaller(auth);
    if (denied) return denied;
    if (!orgStore) {
      return context.json(
        { error: "org_store_unavailable", message: "Organization store is not configured on this server." },
        503,
      );
    }
    return orgStore;
  }

  const purgeSpace = (spaceId: string) => store.purgeSpace(spaceId);

  // ---- Organizations --------------------------------------------------------

  router.post("/v1/admin/orgs", async (context) => {
    const orgs = await requireAdminOrgStore(context);
    if (orgs instanceof Response) return orgs;
    return withOrgErrors(context, async () => {
      const body = await readJsonObject(context);
      const namespaceSchema = parseOptionalNamespaceSchema(body.namespaceSchema);
      const org = await orgs.createOrg({
        slug: body.slug as string,
        name: body.name as string,
        ...(body.metadata !== undefined ? { metadata: body.metadata as Record<string, unknown> } : {}),
        ...(namespaceSchema !== undefined ? { namespaceSchema } : {}),
      });
      return context.json({ org }, 201);
    });
  });

  router.put("/v1/admin/orgs/:org", async (context) => {
    const orgs = await requireAdminOrgStore(context);
    if (orgs instanceof Response) return orgs;
    return withOrgErrors(context, async () => {
      const body = await readJsonObject(context);
      const namespaceSchema = parseOptionalNamespaceSchema(body.namespaceSchema);
      const result = await orgs.upsertOrg(context.req.param("org"), {
        name: body.name as string,
        ...(body.metadata !== undefined ? { metadata: body.metadata as Record<string, unknown> } : {}),
        ...(namespaceSchema !== undefined ? { namespaceSchema } : {}),
      });
      return context.json(result, result.created ? 201 : 200);
    });
  });

  router.get("/v1/admin/orgs", async (context) => {
    const orgs = await requireAdminOrgStore(context);
    if (orgs instanceof Response) return orgs;
    return withOrgErrors(context, async () => {
      return context.json({ orgs: await orgs.listOrgs() });
    });
  });

  router.get("/v1/admin/orgs/:org", async (context) => {
    const orgs = await requireAdminOrgStore(context);
    if (orgs instanceof Response) return orgs;
    return withOrgErrors(context, async () => {
      const slug = context.req.param("org");
      const found = await orgs.getOrg(slug);
      if (!found) {
        return context.json({ error: "not_found", message: `Organization "${slug}" not found.` }, 404);
      }
      return context.json(found);
    });
  });

  router.patch("/v1/admin/orgs/:org", async (context) => {
    const orgs = await requireAdminOrgStore(context);
    if (orgs instanceof Response) return orgs;
    return withOrgErrors(context, async () => {
      const slug = context.req.param("org");
      const body = await readJsonObject(context);
      const namespaceSchema = parseOptionalNamespaceSchema(body.namespaceSchema);
      const org = await orgs.updateOrg(slug, {
        ...(body.name !== undefined ? { name: body.name as string } : {}),
        ...(body.metadata !== undefined ? { metadata: body.metadata as Record<string, unknown> } : {}),
        ...(body.status !== undefined ? { status: body.status as OrgStatus } : {}),
        ...(namespaceSchema !== undefined ? { namespaceSchema } : {}),
      });
      if (!org) {
        return context.json({ error: "not_found", message: `Organization "${slug}" not found.` }, 404);
      }
      return context.json({ org });
    });
  });

  router.delete("/v1/admin/orgs/:org", async (context) => {
    const orgs = await requireAdminOrgStore(context);
    if (orgs instanceof Response) return orgs;
    return withOrgErrors(context, async () => {
      const slug = context.req.param("org");
      const result = await orgs.deleteOrg(slug, purgeSpace);
      if (!result.deleted) {
        return context.json({ error: "not_found", message: `Organization "${slug}" not found.` }, 404);
      }
      const deletedBlobs = await deleteBlobsBestEffort(blobConfig, result.storageUris);
      return context.json({
        deleted: true,
        purgedSpaces: result.purgedSpaces,
        deletedBlobs,
      });
    });
  });

  // ---- Graphs (isolated spaces inside an organization) ----------------------

  router.post("/v1/admin/orgs/:org/graphs", async (context) => {
    const orgs = await requireAdminOrgStore(context);
    if (orgs instanceof Response) return orgs;
    return withOrgErrors(context, async () => {
      const body = await readJsonObject(context);
      const graph = await orgs.createGraph(context.req.param("org"), {
        slug: body.slug as string,
        ...(body.name !== undefined ? { name: body.name as string } : {}),
        ...(body.metadata !== undefined ? { metadata: body.metadata as Record<string, unknown> } : {}),
      });
      return context.json({ graph }, 201);
    });
  });

  router.put("/v1/admin/orgs/:org/graphs/:graph", async (context) => {
    const orgs = await requireAdminOrgStore(context);
    if (orgs instanceof Response) return orgs;
    return withOrgErrors(context, async () => {
      const body = await readJsonObject(context, { allowEmpty: true });
      const result = await orgs.upsertGraph(context.req.param("org"), context.req.param("graph"), {
        ...(body.name !== undefined ? { name: body.name as string } : {}),
        ...(body.metadata !== undefined ? { metadata: body.metadata as Record<string, unknown> } : {}),
      });
      return context.json(result, result.created ? 201 : 200);
    });
  });

  router.get("/v1/admin/orgs/:org/graphs", async (context) => {
    const orgs = await requireAdminOrgStore(context);
    if (orgs instanceof Response) return orgs;
    return withOrgErrors(context, async () => {
      const graphs = await orgs.listGraphs(context.req.param("org"));
      return context.json({ graphs });
    });
  });

  router.get("/v1/admin/orgs/:org/graphs/:graph", async (context) => {
    const orgs = await requireAdminOrgStore(context);
    if (orgs instanceof Response) return orgs;
    return withOrgErrors(context, async () => {
      const orgSlug = context.req.param("org");
      const graphSlug = context.req.param("graph");
      const graph = await orgs.getGraph(orgSlug, graphSlug);
      if (!graph) {
        return context.json({ error: "not_found", message: `Graph "${orgSlug}/${graphSlug}" not found.` }, 404);
      }
      return context.json({ graph });
    });
  });

  router.patch("/v1/admin/orgs/:org/graphs/:graph", async (context) => {
    const orgs = await requireAdminOrgStore(context);
    if (orgs instanceof Response) return orgs;
    return withOrgErrors(context, async () => {
      const orgSlug = context.req.param("org");
      const graphSlug = context.req.param("graph");
      const body = await readJsonObject(context);
      const graph = await orgs.updateGraph(orgSlug, graphSlug, {
        ...(body.name !== undefined ? { name: body.name as string } : {}),
        ...(body.metadata !== undefined ? { metadata: body.metadata as Record<string, unknown> } : {}),
        ...(body.status !== undefined ? { status: body.status as OrgStatus } : {}),
      });
      if (!graph) {
        return context.json({ error: "not_found", message: `Graph "${orgSlug}/${graphSlug}" not found.` }, 404);
      }
      return context.json({ graph });
    });
  });

  router.post("/v1/admin/orgs/:org/graphs/:graph/wipe", async (context) => {
    const orgs = await requireAdminOrgStore(context);
    if (orgs instanceof Response) return orgs;
    return withOrgErrors(context, async () => {
      const result = await orgs.wipeGraph(context.req.param("org"), context.req.param("graph"), purgeSpace);
      const deletedBlobs = await deleteBlobsBestEffort(blobConfig, result.storageUris);
      return context.json({ wiped: true, deletedBlobs });
    });
  });

  router.delete("/v1/admin/orgs/:org/graphs/:graph", async (context) => {
    const orgs = await requireAdminOrgStore(context);
    if (orgs instanceof Response) return orgs;
    return withOrgErrors(context, async () => {
      const orgSlug = context.req.param("org");
      const graphSlug = context.req.param("graph");
      const result = await orgs.deleteGraph(orgSlug, graphSlug, purgeSpace);
      if (!result.deleted) {
        return context.json({ error: "not_found", message: `Graph "${orgSlug}/${graphSlug}" not found.` }, 404);
      }
      const deletedBlobs = await deleteBlobsBestEffort(blobConfig, result.storageUris);
      return context.json({ deleted: true, deletedBlobs });
    });
  });

  // ---- Space-pinned API keys ------------------------------------------------

  router.post("/v1/admin/orgs/:org/graphs/:graph/keys", async (context) => {
    const orgs = await requireAdminOrgStore(context);
    if (orgs instanceof Response) return orgs;
    return withOrgErrors(context, async () => {
      const body = await readJsonObject(context);
      if (body.scopes !== undefined && (!Array.isArray(body.scopes) || body.scopes.some((s) => typeof s !== "string"))) {
        throw new OrgValidationError("scopes must be an array of scope strings.");
      }
      if (body.readAncestors !== undefined && typeof body.readAncestors !== "boolean") {
        throw new OrgValidationError("readAncestors must be a boolean.");
      }
      const created = await orgs.createSpaceKey(context.req.param("org"), context.req.param("graph"), {
        name: body.name as string,
        ...(body.scopes !== undefined ? { scopes: body.scopes as TroveScope[] } : {}),
        ...(body.readAncestors !== undefined ? { readAncestors: body.readAncestors } : {}),
      });
      return context.json(created, 201);
    });
  });

  router.get("/v1/admin/orgs/:org/graphs/:graph/keys", async (context) => {
    const orgs = await requireAdminOrgStore(context);
    if (orgs instanceof Response) return orgs;
    return withOrgErrors(context, async () => {
      const keys = await orgs.listSpaceKeys(context.req.param("org"), context.req.param("graph"));
      return context.json({ keys });
    });
  });

  router.delete("/v1/admin/orgs/:org/graphs/:graph/keys/:keyId", async (context) => {
    const orgs = await requireAdminOrgStore(context);
    if (orgs instanceof Response) return orgs;
    return withOrgErrors(context, async () => {
      const keyId = context.req.param("keyId");
      const revoked = await orgs.revokeSpaceKey(context.req.param("org"), context.req.param("graph"), keyId);
      if (!revoked) {
        return context.json({ error: "not_found", message: `Space API key "${keyId}" not found.` }, 404);
      }
      return context.json({ revoked: true });
    });
  });

  // ---- Hierarchical namespaces & namespace-pinned API keys ------------------

  router.post("/v1/admin/orgs/:org/namespaces", async (context) => {
    const orgs = await requireAdminOrgStore(context);
    if (orgs instanceof Response) return orgs;
    return withOrgErrors(context, async () => {
      const orgSlug = context.req.param("org");
      const body = await readJsonObject(context);
      const namespacePath = resolveOrgNamespacePath(orgSlug, body.path);
      const result = await orgs.ensureNamespacePath(namespacePath, {
        ...(body.name !== undefined ? { name: body.name as string } : {}),
        ...(body.metadata !== undefined ? { metadata: body.metadata as Record<string, unknown> } : {}),
      });
      return context.json(result, result.created ? 201 : 200);
    });
  });

  router.get("/v1/admin/orgs/:org/namespaces", async (context) => {
    const orgs = await requireAdminOrgStore(context);
    if (orgs instanceof Response) return orgs;
    return withOrgErrors(context, async () => {
      const orgSlug = context.req.param("org");
      const prefix = context.req.query("prefix")?.trim() || undefined;
      const namespaces = await orgs.listNamespaceSubtree(orgSlug, prefix);
      return context.json({ namespaces });
    });
  });

  router.delete("/v1/admin/orgs/:org/namespaces", async (context) => {
    const orgs = await requireAdminOrgStore(context);
    if (orgs instanceof Response) return orgs;
    return withOrgErrors(context, async () => {
      const orgSlug = context.req.param("org");
      const queryPrefix = context.req.query("prefix")?.trim() || undefined;
      const body = queryPrefix ? {} : await readJsonObject(context, { allowEmpty: true });
      const bodyPrefix = typeof body.prefix === "string" ? body.prefix.trim() : undefined;
      const prefix = queryPrefix || bodyPrefix;
      if (!prefix) {
        throw new OrgValidationError("prefix query parameter or JSON body field is required.");
      }
      const result = await orgs.deleteNamespaceSubtree(orgSlug, prefix, purgeSpace);
      const deletedBlobs = await deleteBlobsBestEffort(blobConfig, result.storageUris);
      return context.json({
        deleted: result.deleted,
        purgedSpaces: result.purgedSpaces,
        deletedBlobs,
      });
    });
  });

  router.post("/v1/admin/orgs/:org/namespaces/keys", async (context) => {
    const orgs = await requireAdminOrgStore(context);
    if (orgs instanceof Response) return orgs;
    return withOrgErrors(context, async () => {
      const orgSlug = context.req.param("org");
      const body = await readJsonObject(context);
      const namespacePath = resolveOrgNamespacePath(orgSlug, body.path);
      if (body.scopes !== undefined && (!Array.isArray(body.scopes) || body.scopes.some((s) => typeof s !== "string"))) {
        throw new OrgValidationError("scopes must be an array of scope strings.");
      }
      if (body.readAncestors !== undefined && typeof body.readAncestors !== "boolean") {
        throw new OrgValidationError("readAncestors must be a boolean.");
      }
      const created = await orgs.createNamespaceKey(namespacePath, {
        name: body.name as string,
        ...(body.scopes !== undefined ? { scopes: body.scopes as TroveScope[] } : {}),
        ...(body.readAncestors !== undefined ? { readAncestors: body.readAncestors } : {}),
      });
      return context.json(created, 201);
    });
  });

  router.get("/v1/admin/orgs/:org/namespaces/keys", async (context) => {
    const orgs = await requireAdminOrgStore(context);
    if (orgs instanceof Response) return orgs;
    return withOrgErrors(context, async () => {
      const orgSlug = context.req.param("org");
      const rawPath = context.req.query("path")?.trim();
      if (rawPath) {
        const namespacePath = resolveOrgNamespacePath(orgSlug, rawPath);
        const keys = await orgs.listNamespaceKeys(namespacePath);
        return context.json({ keys });
      }
      const spaces = await orgs.listNamespaceSubtree(orgSlug);
      const perSpace = await Promise.all(spaces.map((space) => orgs.listNamespaceKeys(space.namespacePath)));
      const keys = perSpace.flat().sort((left, right) => right.createdAt.localeCompare(left.createdAt));
      return context.json({ keys });
    });
  });

  router.delete("/v1/admin/orgs/:org/namespaces/keys/:keyId", async (context) => {
    const orgs = await requireAdminOrgStore(context);
    if (orgs instanceof Response) return orgs;
    return withOrgErrors(context, async () => {
      const orgSlug = context.req.param("org");
      const keyId = context.req.param("keyId");
      const rawPath = context.req.query("path")?.trim();
      if (rawPath) {
        const namespacePath = resolveOrgNamespacePath(orgSlug, rawPath);
        const revoked = await orgs.revokeNamespaceKey(namespacePath, keyId);
        if (!revoked) {
          return context.json({ error: "not_found", message: `Namespace API key "${keyId}" not found.` }, 404);
        }
        return context.json({ revoked: true });
      }
      const spaces = await orgs.listNamespaceSubtree(orgSlug);
      for (const space of spaces) {
        const revoked = await orgs.revokeNamespaceKey(space.namespacePath, keyId);
        if (revoked) {
          return context.json({ revoked: true });
        }
      }
      return context.json({ error: "not_found", message: `Namespace API key "${keyId}" not found.` }, 404);
    });
  });

  return router;
}
