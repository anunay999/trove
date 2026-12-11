# Design System: Trove

## Overview

Trove is long-term memory for coding agents. The interface has one job: make it obvious that every fact has a source, and that nothing true is overwritten. The look is dark, quiet and precise. Emerald marks what is live and current. Amber marks what was replaced. Everything else stays neutral, so those two colours always mean something.

- **Landing** (`web/src/pages/Landing.tsx`): persuade. A near-black page with a single emerald call to action and a live hero animation.
- **Dashboard** (`web/src/App.tsx` and `web/src/pages/*`): operate. Dark only; there is no light theme.

## Colors

Tokens live in `web/src/index.css`. The landing sets its own values on `.landing-shell` and `.landing-chrome`; the dashboard uses `.dark`, which is always on.

| Role | Landing | Dashboard | Use |
|---|---|---|---|
| Ground | `#08090c` | `#0d0d0d` | Page background |
| Panel | `#0e1116` | `#1a1a19` | Cards, bars, popovers |
| Ink | `#ecebe5` | `#f5f5f2` | Text, headings |
| Muted | `#8e939b` | `#a3a29b` | Secondary text, metadata |
| Hairline | `#1d222b` | `#2c2c2a` | Borders, dividers |
| Signal (emerald) | `#10b981` | `--cta-bg` | Call to action, live memory, focus, active state, citations |
| Replaced (amber) | `#e3a15f` | `--signal` | Superseded facts, history |

Rules:
- Emerald is for "live" and "act here". Don't use it as decoration.
- Amber is only for superseded or replaced. A struck-through title in muted ink plus an amber dot or note.
- Graph node colours come from `typeColor()` in `web/src/lib/viz.ts`; chat retrieval states use `highlightInk()` in `web/src/lib/graphChatState.ts`.

## Typography

- **Display:** Geologica Variable (`--font-display`). Headlines and panel titles, tight tracking (`-0.04em` on the hero), weight 500.
- **UI:** Geist Variable (`--font-sans`). Body 14 to 18px, labels 12 to 13px in sentence case.
- **Data:** Geist Mono Variable (`--font-mono`). Timings, counts, ids, commands. Always tabular numerals.

## Components

- **Bencho blocks** (`web/src/components/bencho/`), restated in Trove tokens: Copy field (`CopyCommand`), FAQ accordion (`Faq`), Tick and Glint sounds (`sounds.ts`, silent under reduced motion).
- **Memory pool** (`web/src/components/landing/MemoryPool.tsx`): the landing hero. Facts are set as type on dark water and refracted through a real ripple simulation (WebGL, flat 2D fallback). The water moves only on story events: a drop of light falls and a fact surfaces (Remember), a correction lands on an old fact and pushes it underneath in amber (Update), a typed question sends one ring that dims everything but the answer (Recall). No dots, no tags, no idle rain. The pointer leaves a faint wake; the early-access form ripples it through `rippleHero()`.
- **Graph modes** (`web/src/pages/GraphView.tsx`): a sliding Graph / Rings / 3D switch. **Rings** (`web/src/components/Rings.tsx`) is a radial tree around one note, adapted from Bencho's network graph.
- **Ask the graph** (`web/src/components/GraphChat.tsx`, `chat.css`): Bencho AI chat input, Thinking trace and Cited answer. Citation chips are numbered in order of first appearance. Hovering one lifts a card and lights the node.

## Motion

- Easing: `cubic-bezier(0.22, 1, 0.36, 1)` for anything that settles; linear only for progress fills and shimmer.
- Durations: 150 to 250ms for state, 400 to 900ms for arrivals.
- Every animation has a reduced-motion path: the pool shows the answered state as one still frame, the Rings flow and halo stop, the chat drops its blur-in.

## Copy

- Plain words over internals. "From the pricing call", not `pricing-call.md · span 3`.
- Sample data is labelled as sample.
- Sentence case everywhere.
