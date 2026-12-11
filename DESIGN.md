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
- **As of** (`web/src/components/landing/AsOf.tsx`): the landing hero, adapted from Bencho's time scrubber, reply versions and cited answer. An agent asks a question; drag (or fling) the day ruler and the answer changes to whatever was true that day, with its source, and the replaced answer named in amber as "kept in history". Play walks from the first fact to today; arrows switch between three questions. Days after today are a hatched band. Hard edges (4 to 6px radii), hairlines, mono uppercase only for labels, dates and counts.
- **Graph modes** (`web/src/pages/GraphView.tsx`): a sliding Graph / Rings / 3D switch. **Rings** (`web/src/components/Rings.tsx`) is a radial tree around one note, adapted from Bencho's network graph. It is also a dial, after Bencho's route-covered: drag anywhere to turn it (a fling coasts), press a note to bring it round to the top and light its path home, press it again to centre on it. A bottom bar steps or plays a tour of the first ring, one leg per note.
- **Ask the graph** (`web/src/components/GraphChat.tsx`, `chat.css`): Bencho AI chat input, Thinking trace and Cited answer. Citation chips are numbered in order of first appearance. Hovering one lifts a card and lights the node.

## Motion

- Easing: `cubic-bezier(0.22, 1, 0.36, 1)` for anything that settles; linear only for progress fills and shimmer.
- Durations: 150 to 250ms for state, 400 to 900ms for arrivals.
- Every animation has a reduced-motion path: the hero jumps instead of springing and Play lands on today, the dial snaps instead of turning, the Rings flow and halo stop, the chat drops its blur-in.

## Copy

- Plain words over internals. "From the pricing call", not `pricing-call.md · span 3`.
- Sample data is labelled as sample.
- Sentence case everywhere.
