import { Hono } from "hono";
import { operationContextFromAuth, type AuthContext, type TroveScope } from "../auth.js";
import {
  GRADUATED_SKILL_STATUSES,
  isGraduatedSkillStatus,
  type GraduatedSkillStore,
} from "../graduatedSkills.js";

export type GraduatedSkillsRouteDeps = {
  graduatedSkillStore: GraduatedSkillStore;
  authorizeRequest: (headers: Headers, scopes: TroveScope[]) => Promise<AuthContext | Response>;
};

export function createGraduatedSkillsRouter(deps: GraduatedSkillsRouteDeps): Hono {
  const { graduatedSkillStore, authorizeRequest } = deps;
  const router = new Hono();

  router.get("/v1/graduated-skills", async (context) => {
    const auth = await authorizeRequest(context.req.raw.headers, ["graph:read"]);
    if (auth instanceof Response) return auth;

    const rawStatus = context.req.query("status");
    if (rawStatus !== undefined && rawStatus !== "" && !isGraduatedSkillStatus(rawStatus)) {
      return context.json(
        {
          error: "invalid_status",
          message: `status must be one of ${GRADUATED_SKILL_STATUSES.join(", ")}.`,
        },
        400,
      );
    }

    const op = operationContextFromAuth(auth);
    const ownerId = op.ownerId ?? "";
    const status = rawStatus && isGraduatedSkillStatus(rawStatus) ? rawStatus : undefined;
    const skills = await graduatedSkillStore.list(ownerId, status);
    return context.json({ skills });
  });

  router.post("/v1/graduated-skills/:id/approve", async (context) => {
    const auth = await authorizeRequest(context.req.raw.headers, ["graph:write:update"]);
    if (auth instanceof Response) return auth;

    const id = context.req.param("id");
    const op = operationContextFromAuth(auth);
    const ownerId = op.ownerId ?? "";
    const skill = await graduatedSkillStore.setStatus(ownerId, id, "active");
    if (!skill) return context.json({ error: "Graduated skill not found" }, 404);
    return context.json({ skill });
  });

  router.post("/v1/graduated-skills/:id/archive", async (context) => {
    const auth = await authorizeRequest(context.req.raw.headers, ["graph:write:update"]);
    if (auth instanceof Response) return auth;

    const id = context.req.param("id");
    const op = operationContextFromAuth(auth);
    const ownerId = op.ownerId ?? "";
    const skill = await graduatedSkillStore.setStatus(ownerId, id, "archived");
    if (!skill) return context.json({ error: "Graduated skill not found" }, 404);
    return context.json({ skill });
  });

  return router;
}
