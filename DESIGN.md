# Design System: Trove

## Overview

Trove helps developers share knowledge across AI agents and see which version each agent retrieved. The homepage shows three agents giving the same wrong answer until someone corrects the rule they share. The dashboard lets developers inspect their own memory graph, connect agents and review activity.

## Colors and corners

The dark dashboard (`.dark`) and homepage (`.landing-shell`) share tokens in `web/src/index.css`. The docs and API guides keep their light and dark modes.

| Token | Dark value | Use |
|---|---|---|
| `--background` | `#000000` | Page |
| `--card` | `#0b0b0b` | Panels and popovers |
| `--muted` | `#161616` | Secondary surfaces |
| `--foreground` | `#ffffff` | Text and headings |
| `--muted-foreground` | `#c2c2c2` | Secondary text and metadata |
| `--border` | `#282828` | Dividers and panel edges |
| `--input` | `#383838` | Input borders |
| `--primary` | `#00f5a0` | Primary actions, focus and active states |
| `--primary-foreground` | `#000000` | Text and icons on green |

Use `--control-radius` (2px at the default text size) for buttons, badges and fields. Use `--panel-radius` (3px) for cards and dialogs. Keep dots and avatars circular.

On the homepage, `--signal` highlights the current value in green. In the dashboard it stays amber for edits and items needing review. Graph node colors come from `typeColor()` in `web/src/lib/viz.ts`. Chat retrieval states use `highlightInk()` in `web/src/lib/graphChatState.ts`.

## Typography

- **Display:** Geologica Variable (`--font-display`). Headlines and panel titles, tight tracking (`-0.04em` on the hero), weight 500.
- **UI:** Geist Variable (`--font-sans`). Body 14 to 18px, labels 12 to 13px in sentence case.
- **Data:** Geist Mono Variable (`--font-mono`). Timings, counts, ids, commands. Always tabular numerals.

## Components

- **Correction demo** (`web/src/components/landing/CorrectionDemo.tsx`) shows three agents repeating an outdated rule. One correction changes all three answers, then the visitor can check that an earlier customer keeps the old terms. Every state shares a grid cell so the card stays the same height.
- **Use cases** (`web/src/components/landing/UseCases.tsx`) shows eight jobs as working scenes. The company brain leads on solid `--primary`: the paths in the logo become lines that carry each kind of knowledge into one mark. `--signal-strong` and `--deep` (#003826) each fill one other scene. Keep the rest on `--card`. Copy lives in `web/src/content/useCases.ts`, and `tests/web-use-cases.test.ts` runs every question through the API.
- **Dashboard charts** (`web/src/components/bencho/`) use shared dark surfaces and retain distinct colors for data categories.
- **Rings** (`web/src/components/Rings.tsx`) places the selected memory at the center of a radial tree. Drag to turn the dial or use the controls to step through the first ring.
- **Ask the graph** (`web/src/components/GraphChat.tsx`) numbers citations in order of first appearance. Hovering a citation shows its source and points to the node.
- **Theme adapters** live in `web/src/themes/`. Update `gothicTheme.ts` for graph chat and run `npm --prefix web run astryx:theme` to rebuild its generated files. The Clerk appearance in `clerk.ts` reads the resolved dashboard tokens.

## Motion

- Easing: `cubic-bezier(0.22, 1, 0.36, 1)` for anything that settles; linear only for progress fills and shimmer.
- Durations: 150 to 250ms for state, 400 to 900ms for arrivals.
- Respect reduced motion. Disable pointer lighting on the homepage, snap the dial into place and skip the chat blur.

## Copy

- Plain words over internals. "From the pricing call", not `pricing-call.md · span 3`.
- Sample data is labelled as sample.
- Sentence case everywhere.
