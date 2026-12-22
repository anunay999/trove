import { Hono } from "hono";
import { z } from "zod";
import { operationContextFromAuth, type AuthContext, type TroveScope } from "../auth.js";
import {
  exportPolicyJson,
  normalizePolicyOwnerId,
  resolveEffectiveWorkspacePolicy,
  resolveWorkspacePolicy,
  serializeResolvedPolicy,
  workspacePolicySchema,
  type PolicyProposalStatus,
  type WorkspacePolicy,
  type WorkspacePolicyStore,
} from "../workspacePolicy.js";
import { refuseTeamPolicyChange, writableTeamId } from "../spaces.js";

export type PolicyRouteDeps = {
  policyStore: WorkspacePolicyStore;
  authorizeRequest: (headers: Headers, scopes: TroveScope[]) => Promise<AuthContext | Response>;
};

const policyModeSchema = z.enum(["merge", "replace"]);
const policySpaceSchema = z.enum(["mine", "team"]);
const proposalStatusQuerySchema = z.enum(["pending", "approved", "dismissed", "all"]);

const wrappedPolicyUpdateSchema = z.object({
  mode: policyModeSchema.default("merge"),
  policy: workspacePolicySchema,
  space: policySpaceSchema.optional(),
}).strict();

const flatPolicyUpdateSchema = workspacePolicySchema.extend({
  mode: policyModeSchema.optional(),
  space: policySpaceSchema.optional(),
});

function resolvePolicyOwner(auth: AuthContext, scope: string | undefined, access: "read" | "write" = "read"): string | Response {
  const choice = scope ?? "mine";
  if (choice !== "mine" && choice !== "team") {
    return Response.json(
      { error: "invalid_scope", message: "scope must be one of mine, team." },
      { status: 400 },
    );
  }
  const op = operationContextFromAuth(auth);
  if (choice === "mine") {
    return normalizePolicyOwnerId(op.ownerId);
  }
  const teamSpace = access === "write" ? writableTeamId(op) : auth.sharedOwnerIds?.[0];
  if (!teamSpace) {
    return Response.json(
      { error: "no_team", message: "You are not in a team." },
      { status: 404 },
    );
  }
  const refusal = access === "write" ? refuseTeamPolicyChange(op) : null;
  if (refusal) return Response.json(refusal, { status: 403 });
  return normalizePolicyOwnerId(teamSpace);
}

/**
 * Build the root-to-leaf policy inheritance chain for `owner`.
 * `auth.ancestorSpaceIds` (and `auth.sharedOwnerIds`) are ordered nearest-parent -> root,
 * so reversing them places the root ancestor first and `owner` (leaf) last so child rules override parent rules.
 */
function buildPolicyOwnerChain(auth: AuthContext, owner: string, scope: string | undefined): string[] {
  if ((scope ?? "mine") !== "mine") return [owner];
  const rawAncestors = auth.ancestorSpaceIds?.length
    ? auth.ancestorSpaceIds
    : (auth.sharedOwnerIds ?? []);
  const rootToParent = [...rawAncestors]
    .reverse()
    .map((id) => normalizePolicyOwnerId(id))
    .filter((id) => id.length > 0 && id !== owner);
  return [...new Set([...rootToParent, owner])];
}

function isTruthyQuery(raw: string | undefined): boolean {
  if (!raw) return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === "true" || normalized === "1";
}

function parsePolicyUpdateBody(
  rawBody: unknown,
  queryMode: string | undefined,
): { mode: "merge" | "replace"; policy: WorkspacePolicy; space?: "mine" | "team" | undefined } {
  const defaultMode = queryMode ? policyModeSchema.parse(queryMode) : "merge";
  if (rawBody && typeof rawBody === "object" && !Array.isArray(rawBody) && "policy" in rawBody) {
    const parsed = wrappedPolicyUpdateSchema.parse(rawBody);
    return {
      mode: parsed.mode,
      policy: parsed.policy,
      space: parsed.space,
    };
  }
  const parsed = flatPolicyUpdateSchema.parse(rawBody);
  const { mode, space, ...policy } = parsed;
  return {
    mode: mode ?? defaultMode,
    policy,
    space,
  };
}

export function createPolicyRouter(deps: PolicyRouteDeps): Hono {
  const { policyStore, authorizeRequest } = deps;
  const router = new Hono();

  router.get("/v1/policy", async (context) => {
    const auth = await authorizeRequest(context.req.raw.headers, ["graph:read"]);
    if (auth instanceof Response) return auth;
    const rawScope = context.req.query("scope");
    const owner = resolvePolicyOwner(auth, rawScope);
    if (owner instanceof Response) return owner;

    const rawStatus = context.req.query("status");
    let status: PolicyProposalStatus | "all" = "pending";
    if (rawStatus !== undefined) {
      const parsedStatus = proposalStatusQuerySchema.safeParse(rawStatus);
      if (!parsedStatus.success) {
        return context.json(
          { error: "invalid_status", message: "status must be one of pending, approved, dismissed, all." },
          400,
        );
      }
      status = parsedStatus.data;
    }

    const effective = isTruthyQuery(context.req.query("effective"));
    if (effective) {
      const ownerChain = buildPolicyOwnerChain(auth, owner, rawScope);
      const [policy, proposals] = await Promise.all([
        resolveEffectiveWorkspacePolicy(policyStore, ownerChain),
        policyStore.listProposals(owner, status),
      ]);
      const resolved = serializeResolvedPolicy(resolveWorkspacePolicy(policy));
      const inheritedFrom = ownerChain.filter((id) => id !== owner);
      return context.json({ policy, resolved, proposals, effective: true, inheritedFrom });
    }

    const [policy, proposals] = await Promise.all([
      policyStore.getPolicy(owner),
      policyStore.listProposals(owner, status),
    ]);
    const resolved = serializeResolvedPolicy(resolveWorkspacePolicy(policy));
    return context.json({ policy, resolved, proposals });
  });

  router.put("/v1/policy", async (context) => {
    const auth = await authorizeRequest(context.req.raw.headers, ["graph:write:update"]);
    if (auth instanceof Response) return auth;

    const rawBody = await context.req.json();
    const { mode, policy: incoming, space } = parsePolicyUpdateBody(rawBody, context.req.query("mode"));
    const owner = resolvePolicyOwner(auth, space ?? context.req.query("scope"), "write");
    if (owner instanceof Response) return owner;

    const updated =
      mode === "replace"
        ? await policyStore.setPolicy(owner, incoming)
        : await policyStore.mergePolicy(owner, incoming);
    const resolved = serializeResolvedPolicy(resolveWorkspacePolicy(updated));
    return context.json({ mode, policy: updated, resolved });
  });

  router.get("/v1/policy/export", async (context) => {
    const auth = await authorizeRequest(context.req.raw.headers, ["graph:read"]);
    if (auth instanceof Response) return auth;
    const owner = resolvePolicyOwner(auth, context.req.query("scope"));
    if (owner instanceof Response) return owner;

    const policy = await policyStore.getPolicy(owner);
    const body = exportPolicyJson(policy);
    return new Response(body, {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": 'attachment; filename="trove.policy.json"',
      },
    });
  });

  router.post("/v1/policy/proposals/:id/approve", async (context) => {
    const auth = await authorizeRequest(context.req.raw.headers, ["graph:write:update"]);
    if (auth instanceof Response) return auth;
    const owner = resolvePolicyOwner(auth, context.req.query("scope"), "write");
    if (owner instanceof Response) return owner;

    const id = context.req.param("id");
    const result = await policyStore.resolveProposal(owner, id, "approve");
    if (!result) {
      return context.json({ error: "not_found", message: `Policy proposal "${id}" not found.` }, 404);
    }
    const resolved = serializeResolvedPolicy(resolveWorkspacePolicy(result.policy));
    return context.json({ proposal: result.proposal, policy: result.policy, resolved });
  });

  router.post("/v1/policy/proposals/:id/dismiss", async (context) => {
    const auth = await authorizeRequest(context.req.raw.headers, ["graph:write:update"]);
    if (auth instanceof Response) return auth;
    const owner = resolvePolicyOwner(auth, context.req.query("scope"), "write");
    if (owner instanceof Response) return owner;

    const id = context.req.param("id");
    const result = await policyStore.resolveProposal(owner, id, "dismiss");
    if (!result) {
      return context.json({ error: "not_found", message: `Policy proposal "${id}" not found.` }, 404);
    }
    const resolved = serializeResolvedPolicy(resolveWorkspacePolicy(result.policy));
    return context.json({ proposal: result.proposal, policy: result.policy, resolved });
  });

  return router;
}
