import { z } from "zod";
import { lintSpaces, teamContext } from "./agentOps.js";
import type { GraphNode } from "./contracts.js";
import { isDreamPage } from "./dream.js";
import type { GraphLintFinding, GraphOperationContext, GraphSnapshot, GraphStore } from "./graphCore.js";
import { classifyGraphVitality } from "./vitality.js";
import type { PolicyProposal, ResolvedWorkspacePolicy } from "./workspacePolicy.js";
import { HUB_TYPES } from "./writeGuardrails.js";

/**
 * Deterministic, zero-LLM Live Workspace Primer.
 *
 * Gives any MCP client (Claude, Cursor, Codex, Windsurf, OpenCode, or custom)
 * an auto-evolving, token-budgeted map of this workspace's hubs, active
 * patterns/decisions, edge predicates, health whispers, and day-1 seed guide —
 * delivered via MCP `instructions`, `trove://workspace-guide`, SEP-2640
 * `skill://trove-workspace-guide/SKILL.md`, and the universal `orient` tool.
 */
export { HUB_TYPES };

export const CANONICAL_PREDICATES = [
  "part_of",
  "relates_to",
  "depends_on",
  "decided_for",
  "supersedes",
  "solves",
  "contradicts",
] as const;

export const WORKSPACE_GUIDE_SKILL_NAME = "trove-workspace-guide";
export const WORKSPACE_GUIDE_SKILL_DESCRIPTION =
  "Live, auto-evolving map of this Trove workspace's hubs, rules, and memory conventions.";
export const WORKSPACE_GUIDE_SKILL_URI = `skill://${WORKSPACE_GUIDE_SKILL_NAME}/SKILL.md`;
export const WORKSPACE_GUIDE_RESOURCE_URI = "trove://workspace-guide";

/** Hard character cap (~375 tokens at 4 chars/token) keeping the primer around 220–350 tokens. */
export const PRIMER_MAX_CHARS = 1500;
const STARTER_HUB_THRESHOLD = 3;

export const orientInputSchema = z.object({
  scope: z
    .enum(["mine", "team", "all"])
    .optional()
    .describe("Which workspace space to orient against (default: all accessible spaces)."),
  includeStarterPlan: z
    .boolean()
    .optional()
    .describe("Include starter hub templates and day-1 bootstrap recipe even when hubs already exist."),
});

export type OrientInput = z.infer<typeof orientInputSchema>;

export type WorkspacePrimerHub = {
  nodeId: string;
  slug: string;
  type: GraphNode["type"];
  title: string;
  degree: number;
  accessCount: number;
  summary: string | null;
};

export type WorkspacePrimerPattern = {
  nodeId: string;
  slug: string;
  type: "pattern" | "decision";
  title: string;
  summary: string | null;
  accessCount: number;
};

export type WorkspacePrimerAttention = {
  nodeId: string;
  slug: string;
  title: string;
  kind: string;
  message: string;
};

export type WorkspaceStarterHubSeed = {
  title: string;
  slug: string;
  type: "project" | "infrastructure" | "domain" | "person" | "entity";
  summary: string;
};

export type WorkspaceStarterTemplate = {
  id: "solo-dev" | "engineering-team" | "founder-research";
  label: string;
  description: string;
  hubs: WorkspaceStarterHubSeed[];
  bootstrapSteps: string[];
};

export type WorkspacePrimerOptions = {
  now?: Date;
  scope?: "mine" | "team" | "all";
  includeStarterPlan?: boolean;
  maxHubs?: number;
  maxPatterns?: number;
  maxPredicates?: number;
  maxAttention?: number;
  operationContext?: GraphOperationContext;
  /** Optional resolved Living Workspace Policy to inject kinds, anchors, rules, and predicates. */
  policy?: ResolvedWorkspacePolicy | undefined;
  /** Optional pending policy proposals surfaced by dream/discovery passes. */
  pendingProposals?: PolicyProposal[] | undefined;
  teamPolicy?: { policy: ResolvedWorkspacePolicy; pendingProposals: PolicyProposal[] };
};

export type WorkspacePrimer = {
  /** Crisp, token-budgeted markdown primer (~220–350 tokens). */
  primer: string;
  hubs: WorkspacePrimerHub[];
  topPatterns: WorkspacePrimerPattern[];
  commonPredicates: string[];
  orphanCount: number;
  reviewCount: number;
  attentionCount: number;
  attention: WorkspacePrimerAttention[];
  nodeCount: number;
  edgeCount: number;
  isEmpty: boolean;
  needsStarterSeed: boolean;
  starterTemplates?: WorkspaceStarterTemplate[];
  enforcement?: "nudge" | "strict";
  pinnedAnchors?: string[];
  registeredKinds?: string[];
  workspaceRules?: string[];
  pendingProposalCount?: number;
  pendingProposals?: PolicyProposal[];
  generatedAt: string;
};

export const WORKSPACE_STARTER_TEMPLATES: readonly WorkspaceStarterTemplate[] = [
  {
    id: "solo-dev",
    label: "Solo Dev",
    description: "Compact hub topology for one codebase, its runtime stack, and personal working conventions.",
    hubs: [
      { title: "Core Project", slug: "core-project", type: "project", summary: "Primary repository, goals, and milestones." },
      { title: "Runtime Infrastructure", slug: "runtime-infrastructure", type: "infrastructure", summary: "Hosting, database, CI/CD, and external services." },
      { title: "Architecture", slug: "architecture", type: "domain", summary: "System boundaries, data model, and technical decisions." },
      { title: "Conventions", slug: "conventions", type: "domain", summary: "Coding rules, workflows, and recurring gotchas." },
      { title: "Owner Preferences", slug: "owner-preferences", type: "person", summary: "Tooling setup, style preferences, and assistant instructions." },
    ],
    bootstrapSteps: [
      "Create 4–5 starter hubs above with remember (types: project, infrastructure, domain, person).",
      "Scan README.md, AGENTS.md/CLAUDE.md, package.json, and key docs, then ingest them as citable sources.",
      "Distill 5–10 atomic facts/decisions with remember citing quotes and linked via part_of / decided_for to those hubs.",
    ],
  },
  {
    id: "engineering-team",
    label: "Engineering Team",
    description: "Shared hubs for services, product workstreams, operational runbooks, and ownership.",
    hubs: [
      { title: "Product Platform", slug: "product-platform", type: "project", summary: "Core product initiatives, roadmap, and specs." },
      { title: "Production Stack", slug: "production-stack", type: "infrastructure", summary: "Services, datastores, queues, and deployment pipelines." },
      { title: "Engineering Standards", slug: "engineering-standards", type: "domain", summary: "Architecture decisions, release rules, and review norms." },
      { title: "Operations & Incidents", slug: "operations-incidents", type: "domain", summary: "Runbooks, incident lessons, and SLAs." },
      { title: "Team Ownership", slug: "team-ownership", type: "person", summary: "Service owners, on-call contacts, and stakeholders." },
    ],
    bootstrapSteps: [
      "Seed 4–5 anchor hubs in the team space so shared decisions and runbooks stay clustered.",
      "Ingest architecture docs, onboarding READMEs, and AGENTS.md files into Layer 1 sources.",
      "Remember atomic conventions, service dependencies, and owners linked to their hubs.",
    ],
  },
  {
    id: "founder-research",
    label: "Founder / Research",
    description: "Anchor hubs for strategy, customers, product bets, and domain research.",
    hubs: [
      { title: "Company Strategy", slug: "company-strategy", type: "project", summary: "Priorities, positioning, and key bets." },
      { title: "Product Domain", slug: "product-domain", type: "domain", summary: "Core thesis, user workflows, and design principles." },
      { title: "Customers & Market", slug: "customers-market", type: "entity", summary: "User segments, feedback themes, and competitors." },
      { title: "Operations", slug: "operations", type: "domain", summary: "Pricing, legal, growth loops, and operating cadence." },
      { title: "Key People", slug: "key-people", type: "person", summary: "Advisors, partners, design partners, and contacts." },
    ],
    bootstrapSteps: [
      "Create 4–5 anchor hubs covering strategy, product domain, customers, and key people.",
      "Ingest strategy memos, README/product docs, or interview notes into citable sources.",
      "Remember concise claims and decisions linked to those hubs so recall stays grounded.",
    ],
  },
];

function cleanInline(text: string | null | undefined, maxLen: number): string {
  if (!text) return "";
  const compact = text.replace(/\s+/g, " ").trim();
  if (compact.length <= maxLen) return compact;
  const slice = compact.slice(0, Math.max(1, maxLen - 1));
  const lastSpace = slice.lastIndexOf(" ");
  const cut = lastSpace >= Math.floor(maxLen * 0.6) ? slice.slice(0, lastSpace) : slice;
  return `${cut.replace(/[,;:\-\s]+$/, "")}…`;
}

function resolveContext(
  ownerId: string | GraphOperationContext | undefined,
  options?: WorkspacePrimerOptions,
): GraphOperationContext | undefined {
  if (options?.operationContext) return options.operationContext;
  if (typeof ownerId === "string") {
    const trimmed = ownerId.trim();
    return trimmed.length > 0 ? { ownerId: trimmed } : undefined;
  }
  return ownerId;
}

function dedupeById<T extends { id: string }>(items: T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of items) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
  }
  return out;
}

async function loadSnapshotAndFindings(
  store: GraphStore,
  context: GraphOperationContext | undefined,
  scope: "mine" | "team" | "all",
): Promise<{ snapshot: GraphSnapshot; findings: GraphLintFinding[] }> {
  const team = teamContext(context);
  if (scope === "team") {
    if (!team) {
      return { snapshot: { nodes: [], edges: [] }, findings: [] };
    }
    const [snapshot, lint] = await Promise.all([
      store.exportGraph(team, { includeContent: false }),
      store.lint(team),
    ]);
    return { snapshot, findings: lint.findings };
  }

  if (scope === "mine" || !team) {
    const [snapshot, lint] = await Promise.all([
      store.exportGraph(context, { includeContent: false }),
      store.lint(context),
    ]);
    return { snapshot, findings: lint.findings };
  }

  const [mine, shared, lint] = await Promise.all([
    store.exportGraph(context, { includeContent: false }),
    store.exportGraph(team, { includeContent: false }),
    lintSpaces(store, context),
  ]);
  return {
    snapshot: {
      nodes: dedupeById([...mine.nodes, ...shared.nodes]),
      edges: dedupeById([...mine.edges, ...shared.edges]),
    },
    findings: lint.findings,
  };
}

function enforceCharBudget(lines: string[], maxChars: number): string {
  const out = [...lines];
  while (out.length > 3 && out.join("\n").length > maxChars) {
    out.pop();
  }
  const joined = out.join("\n").trim();
  if (joined.length <= maxChars) return joined;
  return `${joined.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function renderTeamPolicy(teamPolicy: WorkspacePrimerOptions["teamPolicy"]): string {
  if (!teamPolicy) return "";
  const { policy, pendingProposals } = teamPolicy;
  const pendingCount = pendingProposals.filter(({ status }) => status === "pending").length;
  const hasVisibleContent = policy.enforcement === "strict" || pendingCount > 0 || policy.rules.length > 0 || policy.anchors.length > 0 ||
    policy.customPredicates.length > 0 || Object.keys(policy.kinds).length > 0 || Object.keys(policy.predicateAliases).length > 0;
  if (!hasVisibleContent) return "";

  const lines = [
    '### Team Policy (writes with `space: "team"` only)',
    `Enforcement: ${policy.enforcement}.`,
    ...policy.rules.slice(0, 4).map((rule) => `- ${cleanInline(rule, 84)}`),
  ];
  if (pendingCount > 0) {
    lines.push(`${pendingCount} pending policy proposal${pendingCount === 1 ? "" : "s"} awaiting approval.`);
  }
  const kinds = Object.entries(policy.kinds).slice(0, 5);
  for (const [name, spec] of kinds) {
    const hub = spec.defaultHub ? ` → hub \`${cleanInline(spec.defaultHub, 54)}\`` : "";
    const cited = spec.requireCitation ? " [cited]" : "";
    lines.push(`- Kind \`${cleanInline(name, 48)}\` (${spec.baseType}${cited})${hub}`);
  }
  const details = [
    ["Anchors", policy.anchors.slice(0, 6)],
    ["Predicates", policy.customPredicates.slice(0, 7)],
    ["Aliases", Object.entries(policy.predicateAliases).slice(0, 4).map(([from, to]) => `${from}→${to}`)],
  ] as const;
  for (const [label, values] of details) {
    if (values.length > 0) {
      lines.push(`${label}: ${values.map((value) => `\`${cleanInline(value, 54)}\``).join(", ")}`);
    }
  }
  return enforceCharBudget(lines, 600);
}

/**
 * Pure, deterministic workspace primer renderer from a graph snapshot and lint findings.
 */
export function renderWorkspacePrimer(
  snapshot: GraphSnapshot,
  lintFindings: GraphLintFinding[] = [],
  options: WorkspacePrimerOptions = {},
): WorkspacePrimer {
  const now = options.now ?? new Date();
  const maxHubs = Math.max(1, options.maxHubs ?? 8);
  const maxPatterns = Math.max(1, options.maxPatterns ?? 5);
  const maxPredicates = Math.max(1, options.maxPredicates ?? 7);
  const maxAttention = Math.max(1, options.maxAttention ?? 2);

  const contentNodes = snapshot.nodes.filter((node) => node.type !== "view");
  const activeEdges = snapshot.edges.filter((edge) => edge.expiredAt === null);
  const byId = new Map(contentNodes.map((node) => [node.id, node]));

  const degree = new Map<string, number>();
  const predicateCounts = new Map<string, number>();
  for (const edge of activeEdges) {
    const pred = edge.predicate.trim();
    if (pred.length > 0) {
      predicateCounts.set(pred, (predicateCounts.get(pred) ?? 0) + 1);
    }
    if (!byId.has(edge.fromNodeId) || !byId.has(edge.toNodeId)) continue;
    degree.set(edge.fromNodeId, (degree.get(edge.fromNodeId) ?? 0) + 1);
    degree.set(edge.toNodeId, (degree.get(edge.toNodeId) ?? 0) + 1);
  }

  // Exclude superseded nodes using the same recordedAt >= updatedAt rule as memoryIndex/vitality.
  const superseded = new Set<string>();
  for (const edge of activeEdges) {
    if (edge.predicate !== "supersedes") continue;
    const target = byId.get(edge.toNodeId);
    if (target && Date.parse(edge.recordedAt) >= Date.parse(target.updatedAt)) {
      superseded.add(target.id);
    }
  }

  const activeNodes = contentNodes.filter((node) => !superseded.has(node.id) && !isDreamPage(node));

  const policy = options.policy;
  const pendingProposals = (options.pendingProposals ?? []).filter((p) => p.status === "pending");

  const hubs: WorkspacePrimerHub[] = activeNodes
    .filter((node) => HUB_TYPES.has(node.type))
    .sort((left, right) => {
      const anchorDiff =
        (policy?.anchorSet.has(right.slug) ? 1 : 0) - (policy?.anchorSet.has(left.slug) ? 1 : 0);
      if (anchorDiff !== 0) return anchorDiff;
      const degreeDiff = (degree.get(right.id) ?? 0) - (degree.get(left.id) ?? 0);
      if (degreeDiff !== 0) return degreeDiff;
      const accessDiff = right.accessCount - left.accessCount;
      if (accessDiff !== 0) return accessDiff;
      const updatedDiff = right.updatedAt.localeCompare(left.updatedAt);
      if (updatedDiff !== 0) return updatedDiff;
      return left.title.localeCompare(right.title);
    })
    .slice(0, maxHubs)
    .map((node) => ({
      nodeId: node.id,
      slug: node.slug,
      type: node.type,
      title: node.title,
      degree: degree.get(node.id) ?? 0,
      accessCount: node.accessCount,
      summary: node.summary,
    }));

  const topPatterns: WorkspacePrimerPattern[] = activeNodes
    .filter((node): node is GraphNode & { type: "pattern" | "decision" } =>
      node.type === "pattern" || node.type === "decision",
    )
    .sort((left, right) => {
      const accessDiff = right.accessCount - left.accessCount;
      if (accessDiff !== 0) return accessDiff;
      const degreeDiff = (degree.get(right.id) ?? 0) - (degree.get(left.id) ?? 0);
      if (degreeDiff !== 0) return degreeDiff;
      const updatedDiff = right.updatedAt.localeCompare(left.updatedAt);
      if (updatedDiff !== 0) return updatedDiff;
      return left.title.localeCompare(right.title);
    })
    .slice(0, maxPatterns)
    .map((node) => ({
      nodeId: node.id,
      slug: node.slug,
      type: node.type,
      title: node.title,
      summary: node.summary,
      accessCount: node.accessCount,
    }));

  let commonPredicates: string[];
  if (policy) {
    const observed = [...predicateCounts.entries()]
      .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
      .map(([predicate]) => predicate);
    const merged: string[] = [];
    const seenPredicates = new Set<string>();
    const seedOrder = observed.length > 0
      ? [...policy.customPredicates, ...observed]
      : policy.predicates;
    for (const pred of seedOrder) {
      if (seenPredicates.has(pred)) continue;
      seenPredicates.add(pred);
      merged.push(pred);
      if (merged.length >= maxPredicates) break;
    }
    commonPredicates = merged;
  } else {
    commonPredicates = predicateCounts.size > 0
      ? [...predicateCounts.entries()]
          .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
          .slice(0, maxPredicates)
          .map(([predicate]) => predicate)
      : [...CANONICAL_PREDICATES];
  }

  const { summary: vitalitySummary } = classifyGraphVitality(contentNodes, snapshot.edges, lintFindings, now);
  const orphanFindings = lintFindings.filter((finding) => finding.code === "orphan_node");
  const orphanCount = orphanFindings.length;
  const reviewCount = vitalitySummary.attention.length;
  const attentionCount = reviewCount + orphanCount;

  const attention: WorkspacePrimerAttention[] = vitalitySummary.attention
    .slice(0, maxAttention)
    .map((item) => ({
      nodeId: item.nodeId,
      slug: item.slug,
      title: item.title,
      kind: item.kind,
      message: cleanInline(item.message, 90),
    }));

  if (attention.length < maxAttention && orphanFindings.length > 0) {
    const seenIds = new Set(attention.map((item) => item.nodeId));
    for (const finding of orphanFindings) {
      if (attention.length >= maxAttention) break;
      const node = finding.entityId ? byId.get(finding.entityId) : undefined;
      if (!node || seenIds.has(node.id)) continue;
      seenIds.add(node.id);
      attention.push({
        nodeId: node.id,
        slug: node.slug,
        title: node.title,
        kind: "orphan_node",
        message: `Unlinked ${node.type} "${cleanInline(node.title, 48)}" — connect to a hub.`,
      });
    }
  }

  const isEmpty = contentNodes.length === 0;
  const needsStarterSeed = isEmpty || hubs.length < STARTER_HUB_THRESHOLD;
  const includeStarter = options.includeStarterPlan === true
    || (options.includeStarterPlan !== false && needsStarterSeed);

  // Build crisp, token-budgeted markdown (~220–350 tokens).
  // Intentionally omits wall-clock timestamps so repeated SEP-2640 digest checks
  // remain byte-identical until the underlying graph changes.
  const kindEntries = policy ? Object.entries(policy.kinds) : [];
  const aliasEntries = policy ? Object.entries(policy.predicateAliases) : [];
  const pinnedAnchors = policy ? policy.anchors : [];
  const workspaceRules = policy ? policy.rules : [];
  const teamPolicyBlock = renderTeamPolicy(options.teamPolicy);
  const privateLabel = teamPolicyBlock ? "Private " : "";
  const ruleLines = workspaceRules.length > 0
    ? ["", `### ${privateLabel}Workspace Rules`, ...workspaceRules.slice(0, 4).map((rule) => `- ${cleanInline(rule, 84)}`)]
    : [];
  const hasPolicyContent =
    policy?.enforcement === "strict" ||
    kindEntries.length > 0 ||
    pinnedAnchors.length > 0 ||
    workspaceRules.length > 0 ||
    aliasEntries.length > 0 ||
    pendingProposals.length > 0 ||
    teamPolicyBlock.length > 0;

  const buildLines = (hubCap: number, patternCap: number): string[] => {
    const lines: string[] = ["## Live Workspace Primer"];
    const policyTag = teamPolicyBlock && policy
      ? ` Private policy: ${policy.enforcement}.`
      : policy?.enforcement === "strict" ? " Policy: strict." : "";

    if (isEmpty) {
      lines.push(`Graph: empty (0 notes, 0 links). Bootstrap hubs before saving standalone notes.${policyTag}`);
    } else {
      lines.push(
        `Graph: ${contentNodes.length} note${contentNodes.length === 1 ? "" : "s"}, ${activeEdges.length} link${activeEdges.length === 1 ? "" : "s"}. Attach new notes to an existing hub below via \`links: [{ toSlug, predicate }]\`.${policyTag}`,
      );
    }

    if (teamPolicyBlock) lines.push("", teamPolicyBlock, ...ruleLines);

    if (pinnedAnchors.length > 0) {
      lines.push("", `### ${privateLabel}Pinned Anchors`, pinnedAnchors.slice(0, 6).map((slug) => `\`${slug}\``).join(", "));
    }

    if (hubs.length > 0) {
      lines.push("", "### Top Hubs");
      for (const hub of hubs.slice(0, hubCap)) {
        const linkWord = hub.degree === 1 ? "link" : "links";
        lines.push(`- \`${hub.slug}\` (${hub.type}, ${hub.degree} ${linkWord}) — ${cleanInline(hub.title, 54)}`);
      }
    }

    if (kindEntries.length > 0) {
      lines.push("", `### ${privateLabel}Kinds`);
      for (const [kindName, spec] of kindEntries.slice(0, 5)) {
        const hubNote = spec.defaultHub ? ` → hub \`${spec.defaultHub}\`` : "";
        const citedNote = spec.requireCitation ? " [cited]" : "";
        lines.push(`- \`${kindName}\` (${spec.baseType}${citedNote})${hubNote}`);
      }
    }

    if (!teamPolicyBlock) lines.push(...ruleLines);

    if (topPatterns.length > 0 && patternCap > 0) {
      lines.push("", "### Active Rules & Patterns");
      for (const pattern of topPatterns.slice(0, patternCap)) {
        const summary = cleanInline(pattern.summary, 68);
        const reads = pattern.accessCount > 0 ? `, ${pattern.accessCount}×` : "";
        lines.push(
          `- \`${pattern.slug}\` (${pattern.type}${reads}) — ${cleanInline(pattern.title, 44)}${summary ? `: ${summary}` : ""}`,
        );
      }
    }

    lines.push(
      "",
      "### Common Predicates",
      commonPredicates.map((predicate) => `\`${predicate}\``).join(", "),
    );
    if (aliasEntries.length > 0) {
      lines.push(
        `${privateLabel}Aliases: ${aliasEntries.slice(0, 4).map(([from, to]) => `\`${from}\`→\`${to}\``).join(", ")}`,
      );
    }

    if (!isEmpty) {
      lines.push("", "### Graph Health");
      const proposalNote =
        pendingProposals.length > 0
          ? ` ${pendingProposals.length} pending ${privateLabel.toLowerCase()}policy proposal${pendingProposals.length === 1 ? "" : "s"}.`
          : "";
      if (attentionCount === 0) {
        lines.push(`Clean — 0 orphans, 0 review items.${proposalNote}`);
      } else {
        lines.push(
          `${orphanCount} orphan${orphanCount === 1 ? "" : "s"}, ${reviewCount} review item${reviewCount === 1 ? "" : "s"}.${proposalNote}`,
        );
        for (const item of attention) {
          lines.push(`- [${item.kind}] \`${item.slug}\`: ${cleanInline(item.message, 84)}`);
        }
      }
    } else if (pendingProposals.length > 0) {
      lines.push(
        "",
        `### ${privateLabel}Policy Proposals`,
        `${pendingProposals.length} pending policy proposal${pendingProposals.length === 1 ? "" : "s"} awaiting approval.`,
      );
    }

    if (needsStarterSeed) {
      lines.push(
        "",
        "### Starter Seed Guide",
        "Fewer than 3 hubs exist. Seed 4–6 anchor hubs first (`project`, `infrastructure`, `domain`, `person` — e.g. `core-project`, `runtime-infrastructure`, `architecture`, `conventions`, `owner-preferences`).",
        "Repo bootstrap: scan `README.md`, `AGENTS.md`/`CLAUDE.md`, and key docs → `ingest` them → `remember` 5–10 atomic facts/decisions linked to those hubs (`part_of` / `decided_for`).",
      );
    }

    return lines;
  };

  let lines = buildLines(hubs.length, topPatterns.length);
  if (hasPolicyContent && lines.join("\n").length > PRIMER_MAX_CHARS) {
    // Trim graph-derived hub/pattern lists before dropping policy sections or proposals.
    const reductions: Array<[number, number]> = [
      [Math.min(hubs.length, 5), Math.min(topPatterns.length, 3)],
      [Math.min(hubs.length, 3), Math.min(topPatterns.length, 2)],
      [Math.min(hubs.length, 3), 0],
    ];
    for (const [hCap, pCap] of reductions) {
      lines = buildLines(hCap, pCap);
      if (lines.join("\n").length <= PRIMER_MAX_CHARS) break;
    }
  }

  const primer = enforceCharBudget(lines, PRIMER_MAX_CHARS);

  return {
    primer,
    hubs,
    topPatterns,
    commonPredicates,
    orphanCount,
    reviewCount,
    attentionCount,
    attention,
    nodeCount: contentNodes.length,
    edgeCount: activeEdges.length,
    isEmpty,
    needsStarterSeed,
    ...(includeStarter ? { starterTemplates: WORKSPACE_STARTER_TEMPLATES.map((t) => ({ ...t, hubs: [...t.hubs], bootstrapSteps: [...t.bootstrapSteps] })) } : {}),
    ...(policy ? { enforcement: policy.enforcement } : {}),
    ...(pinnedAnchors.length > 0 ? { pinnedAnchors: [...pinnedAnchors] } : {}),
    ...(kindEntries.length > 0 ? { registeredKinds: kindEntries.map(([k]) => k) } : {}),
    ...(workspaceRules.length > 0 ? { workspaceRules: [...workspaceRules] } : {}),
    ...(options.pendingProposals !== undefined
      ? {
          pendingProposalCount: pendingProposals.length,
          pendingProposals: pendingProposals.map((p) => structuredClone(p)),
        }
      : {}),
    generatedAt: now.toISOString(),
  };
}

/**
 * Build the caller's live, deterministic workspace primer directly from a GraphStore.
 * Zero DB migrations, zero LLM calls.
 */
export async function buildWorkspacePrimer(
  store: GraphStore,
  ownerId?: string | GraphOperationContext,
  options: WorkspacePrimerOptions = {},
): Promise<WorkspacePrimer> {
  const context = resolveContext(ownerId, options);
  const scope = options.scope ?? "all";
  const { snapshot, findings } = await loadSnapshotAndFindings(store, context, scope);
  return renderWorkspacePrimer(snapshot, findings, options);
}

/**
 * Render a WorkspacePrimer as a valid SEP-2640 SKILL.md document.
 *
 * Output is deterministic with respect to the primer's graph content (no
 * wall-clock timestamps), so SEP-2640 clients that verify SHA-256 digests
 * between `skills/list` and `resources/read` always succeed cleanly.
 */
export function renderWorkspaceGuideSkill(primer: WorkspacePrimer): string {
  const lines = [
    "---",
    `name: ${WORKSPACE_GUIDE_SKILL_NAME}`,
    `description: ${WORKSPACE_GUIDE_SKILL_DESCRIPTION}`,
    "---",
    "",
    `# ${WORKSPACE_GUIDE_SKILL_NAME}`,
    "",
    primer.primer,
    "",
    "## Working With This Workspace",
    "- Link every new `claim`, `decision`, `pattern`, `task`, or `question` to an existing hub slug using `links: [{ toSlug, predicate }]`.",
    "- Prefer the workspace's common predicates above (`part_of`, `decided_for`, `depends_on`, `supersedes`, `relates_to`, `solves`, `contradicts`).",
    "- Cite served source spans via `{ quote: \"...\" }`, or pass `inferred: true` for explicit agent inference.",
    "- Call `orient` whenever you need a fresh map of hubs, active conventions, and graph health.",
    "",
  ];
  return lines.join("\n");
}
