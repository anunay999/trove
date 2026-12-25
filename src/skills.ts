/**
 * The companion skills, served by the server.
 *
 * `skills/<name>/SKILL.md` is the single source for three surfaces: the
 * `npx skills add` install, the `/skills.md` and `/skills/<name>.md` routes,
 * and the MCP prompt of the same name. Editing the file updates all three on
 * the next deploy, so the copy a user pastes into a session and the copy their
 * agent installed cannot drift apart.
 *
 * Files are read once and cached; the directory is part of the image.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  SkillCatalog,
  SkillsExtension,
  skillEntry,
  type Skill as McpSkill,
  type SkillReadResult,
  type SkillSource,
} from "@modelcontextprotocol/server/ext/skills";
import { loadSkills as loadSkillCatalog, nodeSkillFiles } from "@modelcontextprotocol/server/ext/skills/node";

export type Skill = {
  name: string;
  description: string;
  /** Markdown body with the frontmatter removed. */
  body: string;
  /** The file as shipped, frontmatter included. */
  raw: string;
  /** Optional agentskills.io license identifier (e.g. "MIT"). */
  license?: string;
  /** Optional agentskills.io compatibility note. */
  compatibility?: string;
  /** Optional agentskills.io metadata key-value map. */
  metadata?: Record<string, string>;
  /** Optional agentskills.io `allowed-tools` list. */
  allowedTools?: string[];
};

const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

type ParsedFrontmatter = {
  name: string | undefined;
  description: string | undefined;
  license: string | undefined;
  compatibility: string | undefined;
  metadata: Record<string, string> | undefined;
  allowedTools: string[] | undefined;
  body: string;
};

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed;
    } catch {
      // Fall back to outer quote strip.
    }
    return trimmed.slice(1, -1);
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed;
}

function parseAllowedToolsValue(inlineValue: string | undefined, listItems: string[]): string[] | undefined {
  const rawItems: string[] = [];
  if (listItems.length > 0) {
    rawItems.push(...listItems);
  } else if (inlineValue) {
    const trimmed = inlineValue.trim();
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      const inner = trimmed.slice(1, -1).trim();
      if (inner) {
        for (const part of inner.split(",")) rawItems.push(unquoteYamlScalar(part));
      }
    } else if (trimmed.includes(",")) {
      for (const part of trimmed.split(",")) rawItems.push(unquoteYamlScalar(part));
    } else {
      for (const part of unquoteYamlScalar(trimmed).split(/\s+/)) rawItems.push(part);
    }
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of rawItems) {
    const clean = item.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out.length > 0 ? out : undefined;
}

function parseFrontmatter(raw: string): ParsedFrontmatter {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(raw);
  if (!match) {
    return {
      name: undefined,
      description: undefined,
      license: undefined,
      compatibility: undefined,
      metadata: undefined,
      allowedTools: undefined,
      body: raw,
    };
  }
  const fields: Record<string, string> = {};
  const metadata: Record<string, string> = {};
  const allowedToolsList: string[] = [];
  let activeBlock: "metadata" | "allowed-tools" | null = null;

  for (const line of (match[1] ?? "").split(/\r?\n/)) {
    const trimmedLine = line.trim();
    if (!trimmedLine || trimmedLine.startsWith("#")) continue;

    if (/^\s+/.test(line) && activeBlock !== null) {
      if (activeBlock === "metadata") {
        const colon = trimmedLine.indexOf(":");
        if (colon > 0) {
          const key = unquoteYamlScalar(trimmedLine.slice(0, colon));
          const val = unquoteYamlScalar(trimmedLine.slice(colon + 1));
          if (key) metadata[key] = val;
        }
        continue;
      }
      if (activeBlock === "allowed-tools") {
        const listMatch = /^-\s+(.+)$/.exec(trimmedLine);
        if (listMatch?.[1]) {
          allowedToolsList.push(unquoteYamlScalar(listMatch[1]));
        }
        continue;
      }
    }

    activeBlock = null;
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim();
    const rawValue = line.slice(colon + 1).trim();

    if (key === "metadata") {
      if (!rawValue) {
        activeBlock = "metadata";
      } else if (rawValue.startsWith("{") && rawValue.endsWith("}")) {
        try {
          const parsed: unknown = JSON.parse(rawValue);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            for (const [mk, mv] of Object.entries(parsed as Record<string, unknown>)) {
              if (mv !== undefined && mv !== null) metadata[mk] = String(mv);
            }
          }
        } catch {
          // Ignore malformed inline metadata object.
        }
      }
      continue;
    }

    if (key === "allowed-tools") {
      if (!rawValue) {
        activeBlock = "allowed-tools";
      } else {
        fields["allowed-tools"] = rawValue;
      }
      continue;
    }

    fields[key] = unquoteYamlScalar(rawValue);
  }

  const allowedTools = parseAllowedToolsValue(fields["allowed-tools"], allowedToolsList);

  return {
    name: fields.name,
    description: fields.description,
    license: fields.license || undefined,
    compatibility: fields.compatibility || undefined,
    metadata: Object.keys(metadata).length > 0 ? metadata : undefined,
    allowedTools,
    body: raw.slice(match[0].length).trim(),
  };
}

const DEFAULT_SKILLS_DIR = "skills";

export function loadSkills(dir?: string): Map<string, Skill> {
  const directory = skillsDirectory(dir);
  const skills = new Map<string, Skill>();
  let entries: string[];
  try {
    entries = readdirSync(directory);
  } catch {
    return skills;
  }
  for (const entry of entries.sort()) {
    if (!SKILL_NAME.test(entry)) continue;
    const path = join(directory, entry, "SKILL.md");
    try {
      if (!statSync(path).isFile()) continue;
    } catch {
      continue;
    }
    const raw = readFileSync(path, "utf8");
    const parsed = parseFrontmatter(raw);
    skills.set(entry, {
      name: parsed.name ?? entry,
      description: parsed.description ?? "",
      body: parsed.body,
      raw,
      ...(parsed.license ? { license: parsed.license } : {}),
      ...(parsed.compatibility ? { compatibility: parsed.compatibility } : {}),
      ...(parsed.metadata ? { metadata: parsed.metadata } : {}),
      ...(parsed.allowedTools ? { allowedTools: parsed.allowedTools } : {}),
    });
  }
  return skills;
}

let cache: { directory: string; skills: Map<string, Skill> } | null = null;

function skillsDirectory(dir?: string): string {
  return resolve(dir ?? DEFAULT_SKILLS_DIR);
}

function skills(dir?: string): Map<string, Skill> {
  const directory = skillsDirectory(dir);
  if (!cache || cache.directory !== directory) cache = { directory, skills: loadSkills(directory) };
  return cache.skills;
}

/**
 * The same folder as an MCP Skills extension catalog (SEP-2640): `skills/list`,
 * `skills/get` and `skill://` resources. Loaded once at startup and attached to
 * every per-request server. Null when the folder cannot be read, so a missing
 * directory degrades to "no skills" exactly as the routes above do.
 */
export async function loadMcpSkillCatalog(dir?: string): Promise<SkillCatalog | null> {
  try {
    return await loadSkillCatalog(skillsDirectory(dir), {
      // Identical for every caller and public at /skills/*.md already.
      cacheHint: { ttlMs: 3_600_000, cacheScope: "public" },
      onWarning: (warning) => console.warn(`[skills] ${warning.path}: ${warning.message}`),
    });
  } catch (error) {
    console.warn("[skills] MCP skills catalog not loaded:", error instanceof Error ? error.message : error);
    return null;
  }
}

export type DynamicSkillProvider = {
  /** SEP-2640 skill directory/frontmatter name (e.g. "trove-workspace-guide"). */
  name: string;
  /** Optional shorthand URIs accepted on resources/read (e.g. "skill://workspace-guide"). */
  aliases?: string[];
  /** Generate the live SKILL.md markdown for this caller, or null to omit. */
  render: () => Promise<string | null>;
};

export type WorkspaceSkillsExtensionOptions = {
  /** Pre-loaded static public catalog from loadMcpSkillCatalog(), if available. */
  staticCatalog?: SkillCatalog | null;
  /** Per-workspace private dynamic skills merged alongside static public skills. */
  dynamicSkills: DynamicSkillProvider[] | (() => Promise<DynamicSkillProvider[]>);
  /** Optional directory for reading static catalog files (defaults to skillsDirectory()). */
  staticDirectory?: string;
};

function canonicalSkillUri(uri: string): string | undefined {
  try {
    return new URL(uri).href;
  } catch {
    return undefined;
  }
}

function mimeTypeForPath(relativePath: string): string {
  const dot = relativePath.lastIndexOf(".");
  if (dot <= 0) return "application/octet-stream";
  const ext = relativePath.slice(dot + 1).toLowerCase();
  if (ext === "md" || ext === "markdown") return "text/markdown";
  if (ext === "txt") return "text/plain";
  if (ext === "json") return "application/json";
  if (ext === "yaml" || ext === "yml") return "application/yaml";
  return "application/octet-stream";
}

function relativeSkillPathFromUri(uri: string): string | null {
  const canonical = canonicalSkillUri(uri);
  if (!canonical || !canonical.startsWith("skill://")) return null;
  const tail = canonical.slice("skill://".length);
  if (!tail) return null;
  const segments = tail.split("/").filter((segment) => segment.length > 0);
  if (segments.length === 0) return null;
  try {
    return segments.map((segment) => decodeURIComponent(segment)).join("/");
  } catch {
    return null;
  }
}

function decodeUtf8(bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

/**
 * Compose a per-workspace private SEP-2640 SkillsExtension merging the static
 * public skill catalog with live, owner-scoped dynamic skills (such as
 * `trove-workspace-guide`).
 *
 * Public HTTP routes (`/skills.md`, `/skills/:name`, `/llms.txt`) remain
 * strictly static and public; only MCP sessions receive private dynamic skills
 * with `cacheScope: "private"`.
 */
export function createWorkspaceSkillsExtension(options: WorkspaceSkillsExtensionOptions): SkillsExtension {
  const staticCatalog = options.staticCatalog ?? null;
  const staticDir = options.staticDirectory ?? skillsDirectory();
  const staticFiles = staticCatalog ? nodeSkillFiles(staticDir) : null;

  const staticEntryByUri = new Map<string, McpSkill>();
  const staticFileByUri = new Map<string, { relativePath: string; mimeType: string }>();
  if (staticCatalog) {
    for (const entry of staticCatalog.entries) {
      const canonical = canonicalSkillUri(entry.uri);
      if (canonical) staticEntryByUri.set(canonical, entry);
      if (entry.resources !== "dynamic") {
        for (const res of entry.resources) {
          const resCanonical = canonicalSkillUri(res.uri);
          const relPath = resCanonical ? relativeSkillPathFromUri(resCanonical) : null;
          if (resCanonical && relPath) {
            staticFileByUri.set(resCanonical, {
              relativePath: relPath,
              mimeType: mimeTypeForPath(relPath),
            });
          }
        }
      }
    }
  }

  const buildDynamic = async (
    provider: DynamicSkillProvider,
  ): Promise<{ entry: McpSkill; markdown: string } | null> => {
    try {
      const markdown = await provider.render();
      if (!markdown) return null;
      const entry = await skillEntry(provider.name, { "SKILL.md": markdown });
      return { entry, markdown };
    } catch (error) {
      console.warn(
        `[skills] dynamic skill "${provider.name}" skipped:`,
        error instanceof Error ? error.message : error,
      );
      return null;
    }
  };

  const matchesProviderUri = (provider: DynamicSkillProvider, canonical: string): boolean => {
    const primary = canonicalSkillUri(`skill://${provider.name}/SKILL.md`);
    if (primary && canonical === primary) return true;
    for (const alias of provider.aliases ?? []) {
      const aliasCanonical = canonicalSkillUri(alias);
      if (aliasCanonical && canonical === aliasCanonical) return true;
    }
    return false;
  };

  const resolveDynamicSkills = async (): Promise<DynamicSkillProvider[]> =>
    typeof options.dynamicSkills === "function" ? options.dynamicSkills() : options.dynamicSkills;

  const source: SkillSource = {
    async list() {
      const byUri = new Map<string, McpSkill>();
      for (const entry of staticCatalog?.entries ?? []) {
        byUri.set(entry.uri, entry);
      }
      for (const provider of await resolveDynamicSkills()) {
        const built = await buildDynamic(provider);
        if (built) byUri.set(built.entry.uri, built.entry);
      }
      const combined = [...byUri.values()].sort((a, b) => (a.uri < b.uri ? -1 : a.uri > b.uri ? 1 : 0));
      return { skills: combined };
    },

    async get(uri) {
      const canonical = canonicalSkillUri(uri);
      if (!canonical) return undefined;
      for (const provider of await resolveDynamicSkills()) {
        const primary = canonicalSkillUri(`skill://${provider.name}/SKILL.md`);
        if (primary && canonical === primary) {
          const built = await buildDynamic(provider);
          return built?.entry;
        }
      }
      return staticEntryByUri.get(canonical);
    },

    async read(uri): Promise<SkillReadResult | undefined> {
      const canonical = canonicalSkillUri(uri);
      if (!canonical) return undefined;
      for (const provider of await resolveDynamicSkills()) {
        if (matchesProviderUri(provider, canonical)) {
          const built = await buildDynamic(provider);
          if (!built) return undefined;
          return { text: built.markdown, mimeType: "text/markdown" };
        }
      }
      const staticFile = staticFileByUri.get(canonical);
      if (!staticFile || !staticFiles) return undefined;
      const bytes = await staticFiles.read(staticFile.relativePath);
      const text = decodeUtf8(bytes);
      return text === undefined
        ? { bytes, mimeType: staticFile.mimeType }
        : { text, mimeType: staticFile.mimeType };
    },

    async listResources() {
      const resources: Array<{ uri: string; name: string; description: string; mimeType: string; size?: number }> = [];
      const seenUris = new Set<string>();
      for (const provider of await resolveDynamicSkills()) {
        const built = await buildDynamic(provider);
        if (!built) continue;
        seenUris.add(built.entry.uri);
        resources.push({
          uri: built.entry.uri,
          name: built.entry.frontmatter.name,
          description: built.entry.frontmatter.description,
          mimeType: "text/markdown",
          size: Buffer.byteLength(built.markdown, "utf8"),
        });
      }
      for (const entry of staticCatalog?.entries ?? []) {
        if (seenUris.has(entry.uri)) continue;
        const manifest = entry.resources !== "dynamic"
          ? entry.resources.find((res) => res.uri === entry.uri)
          : undefined;
        resources.push({
          uri: entry.uri,
          name: entry.frontmatter.name,
          description: entry.frontmatter.description,
          mimeType: "text/markdown",
          ...(manifest ? { size: manifest.size } : {}),
        });
      }
      resources.sort((a, b) => (a.uri < b.uri ? -1 : a.uri > b.uri ? 1 : 0));
      return resources;
    },
  };

  return new SkillsExtension({
    source,
    // Private because this catalog includes owner-specific live workspace skills.
    cacheHint: { ttlMs: 60_000, cacheScope: "private" },
    onWarning: (warning) => console.warn(`[skills] ${warning.path}: ${warning.message}`),
  });
}

/** Test seam: forget the cached directory listing. */
export function resetSkillsCache(): void {
  cache = null;
}

export function listSkills(dir?: string): Skill[] {
  return [...skills(dir).values()];
}

export function getSkill(name: string, dir?: string): Skill | null {
  if (!SKILL_NAME.test(name)) return null;
  return skills(dir).get(name) ?? null;
}

/**
 * Load the markdown body of a portable `agentskills.io` `SKILL.md` by name so
 * declarative memory strategies can reuse standard skill files as prompt
 * templates without executing an agent loop.
 */
export function resolveSkillPromptTemplate(skillName: string, dir?: string): string | null {
  const trimmed = skillName.trim();
  if (!trimmed) return null;
  const skill = getSkill(trimmed, dir);
  if (!skill) return null;
  const body = skill.body.trim();
  return body.length > 0 ? body : null;
}

/** `GET /skills.md`: one line per skill, plus how to install and where the raw files are. */
export function skillsIndexMarkdown(baseUrl: string, dir?: string): string {
  const base = baseUrl.replace(/\/+$/, "");
  const lines = [
    "# Trove skills",
    "",
    "Companion skills for agents that use the Trove memory graph over MCP. Each file is a",
    "complete procedure an agent can follow; paste one into a session, or read it by URL.",
    "",
    "Install all of them for Claude Code:",
    "",
    "```",
    "npx skills add anunay999/trove -g",
    "```",
    "",
    "Or point an agent at a single file:",
    "",
  ];
  for (const skill of listSkills(dir)) {
    lines.push(`- [${skill.name}](${base}/skills/${skill.name}.md) — ${skill.description}`);
  }
  lines.push(
    "",
    `MCP endpoint: ${base}/mcp (Bearer token: a \`trove_*\` API key). The same procedures are exposed as MCP prompts of the same name.`,
    "",
  );
  return lines.join("\n");
}

// llms.txt links should be markdown, so these are raw files rather than GitHub's HTML pages.
const DOCS = "https://raw.githubusercontent.com/anunay999/trove/main/docs";

/** `GET /llms.txt`: the llms.txt convention, pointing at the MCP endpoint, docs and skills. */
export function llmsTxt(baseUrl: string, dir?: string): string {
  const base = baseUrl.replace(/\/+$/, "");
  const lines = [
    "# Trove",
    "",
    "> Trove is an open-source company brain for AI agents: one shared memory that Claude Code, Codex, Cursor and your own apps read and write over MCP or HTTP. Correct a note once and every agent gets the new version on its next lookup. Hosted at https://mytrove.in, or self-host it (MIT).",
    "",
    "Agents load what is known with `recall`, `grep` and `read`, and save or correct it with `remember`, `ingest`, `connect` and `forget`.",
    "",
    "## Connect",
    "",
    `- [MCP endpoint](${base}/mcp): Streamable HTTP. Send a trove_* API key as a Bearer token, or sign in with OAuth where the server has it enabled.`,
    "",
    "## Docs",
    "",
    `- [Quickstart](${DOCS}/quickstart.md): keys, connecting agents, local setup, importing notes.`,
    `- [Agent usage](${DOCS}/agent-usage.md): how agents should use Trove as working memory.`,
    `- [MCP tools](${DOCS}/mcp.md): full tool and resource reference.`,
    `- [OAuth connector](${DOCS}/oauth.md): connecting claude.ai and Claude Desktop.`,
    "",
    "## Skills",
    "",
  ];
  for (const skill of listSkills(dir)) {
    lines.push(`- [${skill.name}](${base}/skills/${skill.name}.md): ${skill.description}`);
  }
  lines.push(
    "",
    `- [All skills](${base}/skills.md)`,
    "",
    "## Optional",
    "",
    "- [Source code](https://github.com/anunay999/trove): the GitHub repository.",
    `- [HTTP API](${DOCS}/agent-api.md): the HTTP API contract.`,
    `- [CLI](${DOCS}/cli.md): the reference CLI.`,
    `- [Deployment](${DOCS}/deployment.md): self-hosting with Docker, Railway and Postgres.`,
    `- [Architecture](${DOCS}/architecture.md): how the system fits together.`,
    "",
  );
  return lines.join("\n");
}
