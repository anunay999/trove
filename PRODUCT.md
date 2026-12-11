# Product

<!-- impeccable:product-schema 1 -->

> Inferred from the repository (README, docs, llms.txt, web app) for the Dec 2026 redesign; the owner was not interviewed first. Facts marked *(inferred)* should be confirmed.

## Platform

web

## Users

- **Primary:** developers who work with several AI coding agents (Claude Code, Codex, Cursor, claude.ai) and are tired of re-explaining context every session. They arrive from GitHub, an MCP directory or a search/answer engine, usually on a laptop, and decide in under a minute whether to connect. *(inferred)*
- **Secondary:** the same people once signed in, using the dashboard to inspect what their agents remember, browse the graph, mint API keys and check graph health. Small teams share a team space.

## Product Purpose

Trove is an open-source MCP memory server: one shared, sourced memory graph that every MCP-capable agent reads and writes. Success is agents that stop re-deriving known facts, and a person who can see and trust what their agents believe.

## Positioning

- Every fact cites the source text that justifies it, or is visibly marked as agent inference.
- Beliefs are superseded, never overwritten: history stays queryable ("what did we believe on March 3?").
- One memory across every agent and client, not a per-tool memory silo.
- Open source (AGPL-3.0), hosted at mytrove.in or self-hosted.

## Operating Context

Agents talk to Trove over MCP (`https://mytrove.in/mcp`) with an API key or OAuth. The tool verbs are `remember`, `recall`, `grep`, `read`, `connect`, `forget`, `ingest`. Humans use the web dashboard at app.mytrove.in: Overview (stats, cadence, health), Graph (force-directed explorer with a reader and a chat), Agents, API keys, Admin. The bare domain serves only the landing page.

## Capabilities and Constraints

- Token-budgeted `recall` packs (hybrid lexical + semantic search, one-hop graph expansion, ACT-R activation).
- Time travel via `asOf`; validity intervals on edges.
- Obsidian vault import; companion Claude Code skills (`npx skills add anunay999/trove -g`).
- Lint: orphans, missing evidence, duplicates, contradictions.
- Background worker embeds and lints every 30 seconds.
- Sign-in is Clerk (GitHub/Google/email) with a waitlist gate; API-key login remains a fallback.
- Web stack: React 19 + Vite + Tailwind v4 SPA; one bundle serves landing and app.

## Brand Commitments

- Name: Trove. Tagline in use: "Context that keeps getting better." Favicon mark at `web/public/favicon.svg`.
- Voice: plain, precise, unhyped; explains mechanisms rather than promising magic.

## Evidence on Hand

- Real product: the dashboard, the graph explorer, the MCP tool list, docs in `docs/`.
- `.github/demo.gif` shows the dashboard with sample notes.
- No customer logos, testimonials, user counts or benchmarks to cite. Do not invent them.

## Product Principles

1. Show the source: trust comes from traceable facts, not claims.
2. History over overwrite: change is recorded, never erased.
3. One memory, every agent.
4. Inspectable by humans: the graph is something you can read, not a black box.
