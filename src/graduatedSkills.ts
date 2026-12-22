import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { DynamicSkillProvider } from "./skills.js";

/**
 * Lifecycle states for a dream-drafted workspace skill:
 * - `candidate`: drafted by Hybrid Dream v2, awaiting human 1-click approval.
 * - `active`: approved by a human; exposed dynamically via MCP `skills/list`.
 * - `archived`: retired by a human; hidden from MCP skills.
 * - `needs_review`: flagged for human review after underlying notes drifted.
 */
export const GRADUATED_SKILL_STATUSES = [
  "candidate",
  "active",
  "archived",
  "needs_review",
] as const;

export type GraduatedSkillStatus = (typeof GRADUATED_SKILL_STATUSES)[number];

export function isGraduatedSkillStatus(value: unknown): value is GraduatedSkillStatus {
  return typeof value === "string" && (GRADUATED_SKILL_STATUSES as readonly string[]).includes(value);
}

export type GraduatedSkill = {
  id: string;
  ownerId: string;
  slug: string;
  title: string;
  description: string;
  bodyMarkdown: string;
  sourceNodeIds: string[];
  status: GraduatedSkillStatus;
  helpedEvidenceCount: number;
  createdAt: string;
  updatedAt: string;
};

export type GraduatedSkillDraft = {
  slug: string;
  title: string;
  description: string;
  bodyMarkdown: string;
  sourceNodeIds?: string[];
  helpedEvidenceCount?: number;
  status?: GraduatedSkillStatus;
};

/**
 * Dynamic workspace skill provider compatible with `createWorkspaceSkillsExtension`
 * in `src/skills.ts` (SEP-2640).
 */
export type DynamicWorkspaceSkill = DynamicSkillProvider;

export type GraduatedSkillStore = {
  list(ownerId: string | null, status?: GraduatedSkillStatus): Promise<GraduatedSkill[]>;
  upsertCandidate(ownerId: string | null, draft: GraduatedSkillDraft): Promise<GraduatedSkill>;
  setStatus(ownerId: string | null, id: string, status: GraduatedSkillStatus): Promise<GraduatedSkill | null>;
  toDynamicWorkspaceSkills(ownerId: string | null): Promise<DynamicWorkspaceSkill[]>;
};

const SKILL_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

/**
 * Normalize an arbitrary title or candidate slug into a valid SEP-2640 skill
 * name matching `/^[a-z0-9][a-z0-9-]{0,63}$/`.
 */
export function normalizeSkillSlug(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/g, "");
  if (cleaned && SKILL_SLUG_PATTERN.test(cleaned)) return cleaned;
  return "workspace-skill";
}

function normalizeOwnerId(ownerId: string | null | undefined): string {
  return (ownerId ?? "").trim();
}

function dedupeNodeIds(nodeIds?: string[]): string[] {
  if (!nodeIds || nodeIds.length === 0) return [];
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const id of nodeIds) {
    const trimmed = id.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    unique.push(trimmed);
  }
  return unique;
}

function sanitizeFrontmatterValue(value: string, fallback: string): string {
  const singleLine = value.replace(/\s+/g, " ").trim() || fallback;
  // Quote if it contains YAML-significant punctuation so frontmatter always parses.
  if (/[:#"'[\]{},&*?|>!%@`-]/.test(singleLine)) {
    return JSON.stringify(singleLine);
  }
  return singleLine;
}

function stripLeadingFrontmatter(markdown: string): string {
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(markdown);
  return (match ? markdown.slice(match[0].length) : markdown).trim();
}

/**
 * Render a graduated skill into deterministic SEP-2640 `SKILL.md` markdown with
 * valid YAML frontmatter (`name`, `description`) and no wall-clock timestamps.
 */
export function renderGraduatedSkillMarkdown(
  skill: Pick<GraduatedSkill, "slug" | "title" | "description" | "bodyMarkdown">,
): string {
  const name = normalizeSkillSlug(skill.slug || skill.title);
  const description = sanitizeFrontmatterValue(skill.description, skill.title || name);
  const body = stripLeadingFrontmatter(skill.bodyMarkdown);
  const content = body.length > 0 ? body : `# ${skill.title || name}\n\n${skill.description}`;
  return [
    "---",
    `name: ${name}`,
    `description: ${description}`,
    "---",
    "",
    content,
    "",
  ].join("\n");
}

function toDynamicSkillProvider(skill: GraduatedSkill): DynamicWorkspaceSkill {
  const slug = normalizeSkillSlug(skill.slug || skill.title);
  const markdown = renderGraduatedSkillMarkdown({ ...skill, slug });
  return {
    name: slug,
    aliases: [`skill://${slug}`, `skill://${slug}/SKILL.md`],
    render: async () => markdown,
  };
}

function normalizeDraft(draft: GraduatedSkillDraft): {
  slug: string;
  title: string;
  description: string;
  bodyMarkdown: string;
  sourceNodeIds: string[];
  helpedEvidenceCount: number;
  explicitStatus?: GraduatedSkillStatus;
} {
  const title = draft.title.trim() || draft.slug.trim() || "Workspace Skill";
  const slug = normalizeSkillSlug(draft.slug || title);
  const description = draft.description.replace(/\s+/g, " ").trim() || title;
  const bodyMarkdown = draft.bodyMarkdown.trim() || `# ${title}\n\n${description}`;
  const helpedEvidenceCount = Number.isFinite(draft.helpedEvidenceCount)
    ? Math.max(0, Math.trunc(draft.helpedEvidenceCount ?? 0))
    : 0;
  return {
    slug,
    title,
    description,
    bodyMarkdown,
    sourceNodeIds: dedupeNodeIds(draft.sourceNodeIds),
    helpedEvidenceCount,
    ...(draft.status ? { explicitStatus: draft.status } : {}),
  };
}

/**
 * In-memory GraduatedSkillStore for tests and memory-backed server mode.
 */
export class InMemoryGraduatedSkillStore implements GraduatedSkillStore {
  private readonly rows = new Map<string, GraduatedSkill>();

  private key(ownerId: string, slug: string): string {
    return `${ownerId}\u0000${slug}`;
  }

  async list(ownerId: string | null, status?: GraduatedSkillStatus): Promise<GraduatedSkill[]> {
    const owner = normalizeOwnerId(ownerId);
    const items = [...this.rows.values()].filter(
      (row) => row.ownerId === owner && (status === undefined || row.status === status),
    );
    items.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || left.slug.localeCompare(right.slug));
    return items.map((row) => ({ ...row, sourceNodeIds: [...row.sourceNodeIds] }));
  }

  async upsertCandidate(ownerId: string | null, draft: GraduatedSkillDraft): Promise<GraduatedSkill> {
    const owner = normalizeOwnerId(ownerId);
    const normalized = normalizeDraft(draft);
    const now = new Date().toISOString();
    const mapKey = this.key(owner, normalized.slug);
    const existing = this.rows.get(mapKey);

    if (existing) {
      // A redraft never touches a skill a person approved or retired; `setStatus` is the only way to change one.
      if (existing.status === "active" || existing.status === "archived") {
        return { ...existing, sourceNodeIds: [...existing.sourceNodeIds] };
      }
      const updated: GraduatedSkill = {
        ...existing,
        title: normalized.title,
        description: normalized.description,
        bodyMarkdown: normalized.bodyMarkdown,
        sourceNodeIds: normalized.sourceNodeIds,
        helpedEvidenceCount: Math.max(existing.helpedEvidenceCount, normalized.helpedEvidenceCount),
        status: normalized.explicitStatus ?? "candidate",
        updatedAt: now,
      };
      this.rows.set(mapKey, updated);
      return { ...updated, sourceNodeIds: [...updated.sourceNodeIds] };
    }

    const created: GraduatedSkill = {
      id: randomUUID(),
      ownerId: owner,
      slug: normalized.slug,
      title: normalized.title,
      description: normalized.description,
      bodyMarkdown: normalized.bodyMarkdown,
      sourceNodeIds: normalized.sourceNodeIds,
      status: normalized.explicitStatus ?? "candidate",
      helpedEvidenceCount: normalized.helpedEvidenceCount,
      createdAt: now,
      updatedAt: now,
    };
    this.rows.set(mapKey, created);
    return { ...created, sourceNodeIds: [...created.sourceNodeIds] };
  }

  async setStatus(ownerId: string | null, id: string, status: GraduatedSkillStatus): Promise<GraduatedSkill | null> {
    const owner = normalizeOwnerId(ownerId);
    for (const [mapKey, row] of this.rows.entries()) {
      if (row.ownerId !== owner || row.id !== id) continue;
      const updated: GraduatedSkill = {
        ...row,
        status,
        updatedAt: new Date().toISOString(),
      };
      this.rows.set(mapKey, updated);
      return { ...updated, sourceNodeIds: [...updated.sourceNodeIds] };
    }
    return null;
  }

  async toDynamicWorkspaceSkills(ownerId: string | null): Promise<DynamicWorkspaceSkill[]> {
    const active = await this.list(ownerId, "active");
    return active.map(toDynamicSkillProvider);
  }
}

export type GraduatedSkillPgPool = Pick<pg.Pool, "query">;

type PgGraduatedSkillRow = {
  id: string;
  owner_id: string;
  slug: string;
  title: string;
  description: string;
  body_markdown: string;
  source_node_ids: string[] | null;
  status: GraduatedSkillStatus;
  helped_evidence_count: number;
  created_at: Date | string;
  updated_at: Date | string;
};

function mapPgRow(row: PgGraduatedSkillRow): GraduatedSkill {
  return {
    id: row.id,
    ownerId: row.owner_id,
    slug: row.slug,
    title: row.title,
    description: row.description,
    bodyMarkdown: row.body_markdown,
    sourceNodeIds: Array.isArray(row.source_node_ids) ? [...row.source_node_ids] : [],
    status: row.status,
    helpedEvidenceCount: Number(row.helped_evidence_count ?? 0),
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
  };
}

/**
 * Postgres-backed GraduatedSkillStore persisting into `graduated_skill`
 * (see `db/migrations/048_graduated_skills.sql`).
 */
export class PgGraduatedSkillStore implements GraduatedSkillStore {
  constructor(private readonly pool: GraduatedSkillPgPool) {}

  async list(ownerId: string | null, status?: GraduatedSkillStatus): Promise<GraduatedSkill[]> {
    const owner = normalizeOwnerId(ownerId);
    const result = status !== undefined
      ? await this.pool.query<PgGraduatedSkillRow>(
          `select id, owner_id, slug, title, description, body_markdown, source_node_ids,
                  status, helped_evidence_count, created_at, updated_at
             from graduated_skill
            where owner_id = $1 and status = $2
            order by updated_at desc, slug asc`,
          [owner, status],
        )
      : await this.pool.query<PgGraduatedSkillRow>(
          `select id, owner_id, slug, title, description, body_markdown, source_node_ids,
                  status, helped_evidence_count, created_at, updated_at
             from graduated_skill
            where owner_id = $1
            order by updated_at desc, slug asc`,
          [owner],
        );
    return result.rows.map(mapPgRow);
  }

  async upsertCandidate(ownerId: string | null, draft: GraduatedSkillDraft): Promise<GraduatedSkill> {
    const owner = normalizeOwnerId(ownerId);
    const normalized = normalizeDraft(draft);
    const result = await this.pool.query<PgGraduatedSkillRow>(
      `insert into graduated_skill (
         owner_id, slug, title, description, body_markdown,
         source_node_ids, status, helped_evidence_count
       )
       values ($1, $2, $3, $4, $5, $6::text[], $7, $8)
       on conflict (owner_id, slug) do update set
         title = excluded.title,
         description = excluded.description,
         body_markdown = excluded.body_markdown,
         source_node_ids = excluded.source_node_ids,
         helped_evidence_count = greatest(graduated_skill.helped_evidence_count, excluded.helped_evidence_count),
         status = excluded.status,
         updated_at = now()
       where graduated_skill.status not in ('active', 'archived')
       returning id, owner_id, slug, title, description, body_markdown, source_node_ids,
                 status, helped_evidence_count, created_at, updated_at`,
      [
        owner,
        normalized.slug,
        normalized.title,
        normalized.description,
        normalized.bodyMarkdown,
        normalized.sourceNodeIds,
        normalized.explicitStatus ?? "candidate",
        normalized.helpedEvidenceCount,
      ],
    );
    // No returned row means the existing skill is approved or retired and was left as it is.
    const row = result.rows[0] ?? (await this.pool.query<PgGraduatedSkillRow>(
      `select id, owner_id, slug, title, description, body_markdown, source_node_ids,
              status, helped_evidence_count, created_at, updated_at
         from graduated_skill
        where owner_id = $1 and slug = $2`,
      [owner, normalized.slug],
    )).rows[0];
    if (!row) throw new Error("PgGraduatedSkillStore.upsertCandidate returned no row");
    return mapPgRow(row);
  }

  async setStatus(ownerId: string | null, id: string, status: GraduatedSkillStatus): Promise<GraduatedSkill | null> {
    const owner = normalizeOwnerId(ownerId);
    const result = await this.pool.query<PgGraduatedSkillRow>(
      `update graduated_skill
          set status = $3, updated_at = now()
        where owner_id = $1 and id = $2
        returning id, owner_id, slug, title, description, body_markdown, source_node_ids,
                  status, helped_evidence_count, created_at, updated_at`,
      [owner, id, status],
    );
    const row = result.rows[0];
    return row ? mapPgRow(row) : null;
  }

  async toDynamicWorkspaceSkills(ownerId: string | null): Promise<DynamicWorkspaceSkill[]> {
    const active = await this.list(ownerId, "active");
    return active.map(toDynamicSkillProvider);
  }
}
