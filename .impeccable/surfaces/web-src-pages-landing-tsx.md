---
version: 1
slug: "web-src-pages-landing-tsx"
primary_target: "web/src/pages/Landing.tsx"
related_targets: ["web/src/App.tsx","web/index.html"]
---

Scope: Trove landing page (web/src/pages/Landing.tsx, web/index.html) and, in the same world, the signed-in dashboard shell.
Mode: Persuade (landing); dashboard surfaces are Operate and inherit the world with restraint.
Audience: developers running several AI coding agents who keep re-explaining context.
Job: understand in seconds what Trove is, believe that its memory is sourced and versioned, connect an agent (copy the MCP command) or join.
Proof: the real MCP verbs, the real connect command, the asOf time-travel mechanism, open source on GitHub. No invented metrics or logos.
Constraints: one SPA bundle for landing and app; Clerk join/login flow and API-key fallback must keep working; SEO + AEO (FAQ structured data, crawlable fallback in index.html, llms.txt).
Build path: code-led (no image generation available). Roll degraded (impeccable.style unreachable); no challengers.

## Direction contract

THESIS: Memory is a core sample, not a chat log. Every belief is a dated layer with its source stamped on it, and nothing is overwritten: older layers sit underneath. Refuses the category default of a near-black page with a glowing node graph.

OWN-WORLD: Glacial lab light. Ground is cold ice white (#EEF3F6), panels a clearer ice (#F8FBFC), ink is abyss blue-black (#0A1C29), mid glacier blue (#2D6F96) for structure, and a single volcanic-ash orange (#E2552B) marking "now" and superseded layers. Strata bands with depth labels in tabular mono, hairline rules, measurement ticks. Display in Geologica (sharpened), UI in Geist, measurements in Geist Mono. Dark app mode is polar night (#071521).

STORY: The visitor sees a core of their agents' memory, reads that each layer cites a source, drags down the depth gauge and watches a belief get superseded but stay readable. They understand "one memory for every agent, with receipts", copy the connect command or join with email, and find answers to the obvious questions in a FAQ.

FIRST VIEWPORT: Left column: headline "Your agents forget. Trove remembers, with receipts." with one line of subcopy, email join form as the primary action, and the copyable `claude mcp add` command beneath. Right column: a tall ice core of six strata (newest on top), each a sourced fact with agent and date; a vertical depth gauge beside it whose ticks swell under the pointer; dragging it to an earlier date restores the superseded layer. The core is at full height of the viewport.

FORM: grounded candidate 3 of 7 (Ice core / geological strata); seed:a60a1c80d7d8d5d1.

FINISH: "unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance"
