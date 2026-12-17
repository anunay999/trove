import { readFile } from "node:fs/promises";
import { basename, extname, resolve } from "node:path";
import type { TroveScope } from "../src/auth.js";
import { TroveHttpClient } from "../src/httpClient.js";
import { writeObsidianVaultExport } from "../src/obsidianExport.js";
import type {
  CaptureInput,
  CreateViewInput,
  EnqueueJobInput,
  GraphJobKind,
  GraphJobStatus,
} from "../src/contracts.js";

type ParsedArgs = {
  command: string;
  positionals: string[];
  flags: Record<string, string | boolean>;
};

const CLI_INTERFACE_ID = "cli";

const MIME_BY_EXTENSION: Record<string, string> = {
  ".pdf": "application/pdf",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".ppt": "application/vnd.ms-powerpoint",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".csv": "text/csv",
  ".json": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg",
};

const SCOPE_ALIASES: Record<string, TroveScope> = {
  read: "graph:read",
  write: "graph:write",
  export: "graph:export",
  admin: "graph:admin",
};

const parsed = parseArgs(process.argv.slice(2));
if (parsed.flags.space === true) {
  console.error("--space requires a value (<org>/<graph> or <graph>).");
  process.exit(1);
}
if (parsed.flags.org === true) {
  console.error("--org requires a value (<org>).");
  process.exit(1);
}
const space = optionalStringFlag(parsed, "space") ?? (process.env.TROVE_SPACE?.trim() || undefined);
const org = optionalStringFlag(parsed, "org");

const clientOptions = {
  baseUrl: process.env.TROVE_BASE_URL ?? "http://localhost:8787",
  interfaceId: CLI_INTERFACE_ID,
  ...(process.env.TROVE_SERVICE_TOKEN ? { token: process.env.TROVE_SERVICE_TOKEN } : {}),
  ...(space ? { space } : {}),
  ...(org ? { org } : {}),
};
const client = new TroveHttpClient(clientOptions);

try {
  switch (parsed.command) {
    case "ready":
      printJson(await client.ready());
      break;
    case "me":
      printJson(await client.me());
      break;
    case "query":
      await query(parsed);
      break;
    case "capture":
      await capture(parsed);
      break;
    case "upload":
      await upload(parsed);
      break;
    case "lint":
      printJson(await client.lint());
      break;
    case "index":
      process.stdout.write((await client.memoryIndex()).text);
      break;
    case "events":
      await events(parsed);
      break;
    case "jobs":
      await jobs(parsed);
      break;
    case "views":
      await views(parsed);
      break;
    case "create-view":
      await createView(parsed);
      break;
    case "read-view":
      await readView(parsed);
      break;
    case "delete-view":
      await deleteView(parsed);
      break;
    case "enqueue-job":
      await enqueueJob(parsed);
      break;
    case "run-job":
      await runJob(parsed);
      break;
    case "export-obsidian":
      await exportObsidian(parsed);
      break;
    case "orgs":
      await orgsCommand(parsed);
      break;
    case "graphs":
      await graphsCommand(parsed);
      break;
    case "keys":
      await keysCommand(parsed);
      break;
    case "help":
    case "":
      printHelp();
      break;
    default:
      throw new Error(`Unknown command: ${parsed.command}`);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}

async function query(args: ParsedArgs): Promise<void> {
  const queryText = args.positionals.join(" ").trim() || stringFlag(args, "query");
  if (!queryText) throw new Error("query requires text.");

  printJson(await client.search({
    query: queryText,
    includeTextUnits: booleanFlag(args, "text-units", true),
    mode: stringFlag(args, "mode", "hybrid") as "lexical" | "semantic" | "hybrid",
    limit: numberFlag(args, "limit", 10),
  }));
}

async function capture(args: ParsedArgs): Promise<void> {
  const title = stringFlag(args, "title");
  const summary = stringFlag(args, "summary");
  if (!title) throw new Error("capture requires --title.");
  if (!summary) throw new Error("capture requires --summary.");

  const input: CaptureInput = {
    title,
    summary,
    type: stringFlag(args, "type", "claim") as CaptureInput["type"],
    content: stringFlag(args, "content") || undefined,
    evidence: [],
    links: [],
  };

  printJson(await client.capture(input));
}

async function upload(args: ParsedArgs): Promise<void> {
  const filePath = args.positionals[0];
  if (!filePath) throw new Error("upload requires <filePath>.");
  const resolvedPath = resolve(filePath);
  const bytes = new Uint8Array(await readFile(resolvedPath));
  const filename = basename(resolvedPath);
  const mimeType = optionalStringFlag(args, "mime-type") ?? MIME_BY_EXTENSION[extname(filename).toLowerCase()];
  const title = optionalStringFlag(args, "title");
  const uri = optionalStringFlag(args, "uri");
  const caption = optionalStringFlag(args, "caption");
  const metadata = optionalJsonObjectFlag(args, "metadata");

  printJson(await client.uploadFile({
    filename,
    bytes,
    ...(mimeType ? { mimeType } : {}),
    ...(title ? { title } : {}),
    ...(uri ? { uri } : {}),
    ...(caption ? { caption } : {}),
    ...(metadata ? { metadata } : {}),
  }));
}

async function orgsCommand(args: ParsedArgs): Promise<void> {
  const [sub = "", ...rest] = args.positionals;
  switch (sub) {
    case "list":
      printJson(await client.listOrgs());
      return;
    case "create": {
      const slug = rest[0];
      const name = rest.slice(1).join(" ").trim() || optionalStringFlag(args, "name");
      if (!slug || !name) throw new Error("orgs create requires <slug> <name>.");
      const metadata = optionalJsonObjectFlag(args, "metadata");
      printJson(await client.createOrg({
        slug,
        name,
        ...(metadata ? { metadata } : {}),
      }));
      return;
    }
    case "get": {
      const slug = rest[0];
      if (!slug) throw new Error("orgs get requires <slug>.");
      printJson(await client.getOrg(slug));
      return;
    }
    case "suspend": {
      const slug = rest[0];
      if (!slug) throw new Error("orgs suspend requires <slug>.");
      printJson(await client.updateOrg(slug, { status: "suspended" }));
      return;
    }
    case "activate": {
      const slug = rest[0];
      if (!slug) throw new Error("orgs activate requires <slug>.");
      printJson(await client.updateOrg(slug, { status: "active" }));
      return;
    }
    case "delete": {
      const slug = rest[0];
      if (!slug) throw new Error("orgs delete requires <slug>.");
      printJson(await client.deleteOrg(slug));
      return;
    }
    default:
      throw new Error(
        `Unknown orgs subcommand: ${sub || "(missing)"}. Expected: list | create | get | suspend | activate | delete`,
      );
  }
}

async function graphsCommand(args: ParsedArgs): Promise<void> {
  const [sub = "", ...rest] = args.positionals;
  switch (sub) {
    case "list": {
      const orgSlug = rest[0];
      if (!orgSlug) throw new Error("graphs list requires <org>.");
      printJson(await client.listGraphs(orgSlug));
      return;
    }
    case "create": {
      const orgSlug = rest[0];
      const slug = rest[1];
      if (!orgSlug || !slug) throw new Error("graphs create requires <org> <slug> [name].");
      const name = rest.slice(2).join(" ").trim() || optionalStringFlag(args, "name");
      const metadata = optionalJsonObjectFlag(args, "metadata");
      printJson(await client.createGraph(orgSlug, {
        slug,
        ...(name ? { name } : {}),
        ...(metadata ? { metadata } : {}),
      }));
      return;
    }
    case "get": {
      const orgSlug = rest[0];
      const slug = rest[1];
      if (!orgSlug || !slug) throw new Error("graphs get requires <org> <slug>.");
      printJson(await client.getGraph(orgSlug, slug));
      return;
    }
    case "suspend": {
      const orgSlug = rest[0];
      const slug = rest[1];
      if (!orgSlug || !slug) throw new Error("graphs suspend requires <org> <slug>.");
      printJson(await client.updateGraph(orgSlug, slug, { status: "suspended" }));
      return;
    }
    case "activate": {
      const orgSlug = rest[0];
      const slug = rest[1];
      if (!orgSlug || !slug) throw new Error("graphs activate requires <org> <slug>.");
      printJson(await client.updateGraph(orgSlug, slug, { status: "active" }));
      return;
    }
    case "wipe": {
      const orgSlug = rest[0];
      const slug = rest[1];
      if (!orgSlug || !slug) throw new Error("graphs wipe requires <org> <slug>.");
      printJson(await client.wipeGraph(orgSlug, slug));
      return;
    }
    case "delete": {
      const orgSlug = rest[0];
      const slug = rest[1];
      if (!orgSlug || !slug) throw new Error("graphs delete requires <org> <slug>.");
      printJson(await client.deleteGraph(orgSlug, slug));
      return;
    }
    default:
      throw new Error(
        `Unknown graphs subcommand: ${sub || "(missing)"}. Expected: list | create | get | suspend | activate | wipe | delete`,
      );
  }
}

async function keysCommand(args: ParsedArgs): Promise<void> {
  const [sub = "", ...rest] = args.positionals;
  switch (sub) {
    case "list": {
      const orgSlug = rest[0];
      const graphSlug = rest[1];
      if (!orgSlug || !graphSlug) throw new Error("keys list requires <org> <graph>.");
      printJson(await client.listSpaceKeys(orgSlug, graphSlug));
      return;
    }
    case "create": {
      const orgSlug = rest[0];
      const graphSlug = rest[1];
      const name = rest.slice(2).join(" ").trim() || optionalStringFlag(args, "name");
      if (!orgSlug || !graphSlug || !name) {
        throw new Error("keys create requires <org> <graph> <name> [--scopes read,write,export].");
      }
      const rawScopes = optionalCsvFlag(args, "scopes");
      const scopes = rawScopes?.map((scope) => (SCOPE_ALIASES[scope.toLowerCase()] ?? scope) as TroveScope);
      printJson(await client.createSpaceKey(orgSlug, graphSlug, {
        name,
        ...(scopes ? { scopes } : {}),
      }));
      return;
    }
    case "revoke": {
      const orgSlug = rest[0];
      const graphSlug = rest[1];
      const keyId = rest[2];
      if (!orgSlug || !graphSlug || !keyId) {
        throw new Error("keys revoke requires <org> <graph> <keyId>.");
      }
      printJson(await client.revokeSpaceKey(orgSlug, graphSlug, keyId));
      return;
    }
    default:
      throw new Error(`Unknown keys subcommand: ${sub || "(missing)"}. Expected: list | create | revoke`);
  }
}

async function exportObsidian(args: ParsedArgs): Promise<void> {
  const outputDir = resolve(args.positionals[0] ?? "exports/obsidian");
  const vaultExport = await client.exportObsidian();
  const result = await writeObsidianVaultExport(outputDir, vaultExport);
  printJson({
    ...result,
    fileCount: vaultExport.manifest.fileCount,
    contentSha256: vaultExport.manifest.contentSha256,
  });
}

async function jobs(args: ParsedArgs): Promise<void> {
  const result = await client.jobs({
    status: optionalStringFlag(args, "status") as GraphJobStatus | undefined,
    kind: optionalStringFlag(args, "kind") as GraphJobKind | undefined,
    limit: numberFlag(args, "limit", 25),
  });
  if (booleanFlag(args, "full", false)) {
    printJson(result);
    return;
  }

  printJson({
    jobs: result.jobs.map((job) => ({
      id: job.id,
      kind: job.kind,
      status: job.status,
      priority: job.priority,
      dedupeKey: job.dedupeKey,
      attempts: job.attempts,
      error: job.error,
      resultSummary: summarizeJobResult(job.result),
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      finishedAt: job.finishedAt,
    })),
  });
}

async function events(args: ParsedArgs): Promise<void> {
  printJson(await client.events({
    afterCursor: optionalStringFlag(args, "after-cursor"),
    limit: numberFlag(args, "limit", 25),
  }));
}

async function views(args: ParsedArgs): Promise<void> {
  printJson(await client.views({
    query: optionalStringFlag(args, "query"),
    limit: numberFlag(args, "limit", 25),
  }));
}

async function createView(args: ParsedArgs): Promise<void> {
  const title = stringFlag(args, "title") || args.positionals.join(" ").trim();
  if (!title) throw new Error("create-view requires --title or a positional title.");

  const input: CreateViewInput = {
    title,
    slug: optionalStringFlag(args, "slug"),
    rootNodeId: optionalStringFlag(args, "root-node-id"),
    rootSlug: optionalStringFlag(args, "root-slug"),
    query: optionalStringFlag(args, "query"),
    summary: optionalStringFlag(args, "summary"),
    depth: numberFlag(args, "depth", 1),
    predicates: optionalCsvFlag(args, "predicates"),
    layout: parseJsonObjectFlag(args, "layout-json", {}),
  };
  printJson(await client.createView(input));
}

async function readView(args: ParsedArgs): Promise<void> {
  const identifier = args.positionals[0] ?? optionalStringFlag(args, "slug") ?? optionalStringFlag(args, "view-id");
  if (!identifier) throw new Error("read-view requires a slug or view id.");
  const byId = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(identifier);
  printJson(await client.readView(byId ? { viewId: identifier } : { slug: identifier }));
}

async function deleteView(args: ParsedArgs): Promise<void> {
  const identifier = args.positionals[0] ?? optionalStringFlag(args, "slug") ?? optionalStringFlag(args, "view-id");
  if (!identifier) throw new Error("delete-view requires a slug or view id.");
  const byId = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(identifier);
  printJson(await client.deleteView(byId ? { viewId: identifier } : { slug: identifier }));
}

async function enqueueJob(args: ParsedArgs): Promise<void> {
  const kind = args.positionals[0] ?? stringFlag(args, "kind");
  if (!kind) throw new Error("enqueue-job requires a job kind.");

  const input: EnqueueJobInput = {
    kind: kind as EnqueueJobInput["kind"],
    payload: parseJsonObjectFlag(args, "payload-json", {}),
    priority: numberFlag(args, "priority", 50),
    dedupeKey: optionalStringFlag(args, "dedupe-key"),
  };
  printJson(await client.enqueueJob(input));
}

async function runJob(args: ParsedArgs): Promise<void> {
  printJson(await client.runJob({
    jobId: args.positionals[0] ?? optionalStringFlag(args, "job-id"),
  }));
}

function parseArgs(rawArgs: string[]): ParsedArgs {
  const flags: Record<string, string | boolean> = {};
  const allPositionals: string[] = [];

  for (let index = 0; index < rawArgs.length; index += 1) {
    const arg = rawArgs[index];
    if (!arg) continue;
    if (arg === "-h" || arg === "--help") {
      flags.help = true;
      continue;
    }
    if (!arg.startsWith("--")) {
      allPositionals.push(arg);
      continue;
    }

    const eqIndex = arg.indexOf("=");
    if (eqIndex > 2) {
      const key = arg.slice(2, eqIndex);
      flags[key] = arg.slice(eqIndex + 1);
      continue;
    }

    const key = arg.slice(2);
    const next = rawArgs[index + 1];
    if (next && !next.startsWith("--")) {
      flags[key] = next;
      index += 1;
    } else {
      flags[key] = true;
    }
  }

  const [command = "", ...positionals] = allPositionals;
  if (!command && flags.help) {
    return { command: "help", positionals: [], flags };
  }
  return { command, positionals, flags };
}

function stringFlag(args: ParsedArgs, name: string, fallback = ""): string {
  const value = args.flags[name];
  return typeof value === "string" ? value : fallback;
}

function optionalStringFlag(args: ParsedArgs, name: string): string | undefined {
  const value = stringFlag(args, name).trim();
  return value || undefined;
}

function numberFlag(args: ParsedArgs, name: string, fallback: number): number {
  const value = Number(args.flags[name] ?? fallback);
  if (!Number.isFinite(value)) throw new Error(`--${name} must be a number.`);
  return value;
}

function booleanFlag(args: ParsedArgs, name: string, fallback: boolean): boolean {
  const value = args.flags[name];
  if (value === undefined) return fallback;
  if (typeof value === "boolean") return value;
  return !["false", "0", "no"].includes(value.toLowerCase());
}

function optionalCsvFlag(args: ParsedArgs, name: string): string[] | undefined {
  const value = optionalStringFlag(args, name);
  return value ? value.split(",").map((part) => part.trim()).filter(Boolean) : undefined;
}

function parseJsonObjectFlag(args: ParsedArgs, name: string, fallback: Record<string, unknown>): Record<string, unknown> {
  const raw = stringFlag(args, name);
  if (!raw) return fallback;
  const parsedValue = JSON.parse(raw) as unknown;
  if (!parsedValue || typeof parsedValue !== "object" || Array.isArray(parsedValue)) {
    throw new Error(`--${name} must be a JSON object.`);
  }
  return parsedValue as Record<string, unknown>;
}

function optionalJsonObjectFlag(args: ParsedArgs, name: string): Record<string, unknown> | undefined {
  const raw = stringFlag(args, name);
  if (!raw) return undefined;
  return parseJsonObjectFlag(args, name, {});
}

function printJson(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}

function summarizeJobResult(result: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!result) return null;
  const manifest = asRecord(result.manifest);
  const lint = asRecord(result.lint);
  const missing = asRecord(result.missing);
  return {
    ...(typeof result.fileCount === "number" ? { fileCount: result.fileCount } : {}),
    ...(manifest ? {
      manifest: {
        fileCount: manifest.fileCount,
        contentSha256: manifest.contentSha256,
      },
    } : {}),
    ...(lint ? { lint } : {}),
    ...(missing ? { missing } : {}),
    ...(typeof result.status === "string" ? { status: result.status } : {}),
    ...(typeof result.provider === "string" ? { provider: result.provider } : {}),
    ...(typeof result.model === "string" ? { model: result.model } : {}),
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function printHelp(): void {
  console.log([
    "Trove CLI",
    "",
    "Environment:",
    "  TROVE_BASE_URL       default http://localhost:8787",
    "  TROVE_SERVICE_TOKEN  Bearer token for hosted service calls",
    "  TROVE_SPACE          default target graph space (<org>/<graph> or <graph>)",
    "",
    "Global Flags (before or after command):",
    "  --space <org/graph | graph>  target an isolated graph space (X-Trove-Space)",
    "  --org <org>                  companion org slug when --space omits <org>/ (X-Trove-Org)",
    "",
    "Commands:",
    "  ready",
    "  me",
    "  query <text> [--limit 10] [--text-units false] [--mode hybrid]",
    "  capture --title <title> --summary <summary> [--type claim] [--content <text>]",
    "  upload <filePath> [--title ...] [--uri ...] [--caption ...] [--metadata '<json>']",
    "  lint",
    "  index                      session-start memory index (markdown)",
    "  events [--after-cursor cursor] [--limit 25]",
    "  views [--query text] [--limit 25]",
    "  create-view --title <title> [--root-slug slug | --query text] [--depth 1]",
    "  read-view <slug-or-id>",
    "  delete-view <slug-or-id>",
    "  jobs [--status pending] [--kind lint_graph] [--limit 25] [--full]",
    "  enqueue-job <kind> [--priority 50] [--dedupe-key key] [--payload-json '{}']",
    "  run-job [job-id]",
    "  export-obsidian [output-dir]",
    "",
    "Admin Commands (Orgs, Graphs, Pinned Space Keys):",
    "  orgs list",
    "  orgs create <slug> <name>",
    "  orgs get <slug>",
    "  orgs suspend <slug>",
    "  orgs activate <slug>",
    "  orgs delete <slug>",
    "  graphs list <org>",
    "  graphs create <org> <slug> [name]",
    "  graphs get <org> <slug>",
    "  graphs suspend <org> <slug>",
    "  graphs activate <org> <slug>",
    "  graphs wipe <org> <slug>",
    "  graphs delete <org> <slug>",
    "  keys list <org> <graph>",
    "  keys create <org> <graph> <name> [--scopes read,write,export]",
    "  keys revoke <org> <graph> <keyId>",
  ].join("\n"));
}
