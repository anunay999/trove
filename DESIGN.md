---
name: Trove
description: One sourced, versioned memory for every agent, drawn as a core sample in glacial lab light.
colors:
  ice-ground: "#eef3f6"
  ice-panel: "#f8fbfc"
  core-ice: "#f6fafc"
  frost: "#e1e9ee"
  hairline: "#d2dde4"
  field-edge: "#c7d4dc"
  abyss-ink: "#0a1c29"
  ice-on-ink: "#f3f8fa"
  slate-text: "#4f606b"
  glacier-blue: "#2d6f96"
  glacier-soft: "#c9dce8"
  ice-deep: "#123e5a"
  ash-signal: "#e2552b"
  ash-signal-strong: "#b13d17"
  fault-red: "#c8361f"
  deep-band: "#0c2a3e"
  band-ice-text: "#e8f1f6"
  band-ice-muted: "#a3bfd0"
  band-ember: "#ff9a76"
  polar-night: "#071521"
  polar-panel: "#0c1e2c"
  polar-ink: "#e3ecf1"
  polar-glacier: "#5fa8d3"
  polar-signal: "#ff6a3d"
typography:
  display:
    fontFamily: "Geologica Variable, Geist Variable, system-ui, sans-serif"
    fontSize: "clamp(2.5rem, 5vw, 4.4rem)"
    fontWeight: 500
    lineHeight: 0.98
    letterSpacing: "-0.04em"
    fontVariation: "'SHRP' 40"
    fontFeature: "'ss01'"
  headline:
    fontFamily: "Geologica Variable, Geist Variable, system-ui, sans-serif"
    fontSize: "clamp(1.75rem, 3.4vw, 2.6rem)"
    fontWeight: 500
    lineHeight: 1.08
    letterSpacing: "-0.03em"
    fontVariation: "'SHRP' 40"
  title:
    fontFamily: "Geologica Variable, Geist Variable, system-ui, sans-serif"
    fontSize: "1.25rem"
    fontWeight: 500
    lineHeight: 1.3
    letterSpacing: "-0.02em"
    fontVariation: "'SHRP' 40"
  stat:
    fontFamily: "Geologica Variable, Geist Variable, system-ui, sans-serif"
    fontSize: "28px"
    fontWeight: 500
    lineHeight: 1
    letterSpacing: "-0.03em"
    fontFeature: "'tnum'"
  body-lead:
    fontFamily: "Geist Variable, SF Pro Display, Helvetica Neue, system-ui, sans-serif"
    fontSize: "17px"
    fontWeight: 400
    lineHeight: 1.625
  body:
    fontFamily: "Geist Variable, SF Pro Display, Helvetica Neue, system-ui, sans-serif"
    fontSize: "15px"
    fontWeight: 400
    lineHeight: 1.6
  label:
    fontFamily: "Geist Variable, SF Pro Display, Helvetica Neue, system-ui, sans-serif"
    fontSize: "13px"
    fontWeight: 400
    lineHeight: 1.4
  measure:
    fontFamily: "Geist Mono Variable, SF Mono, JetBrains Mono, ui-monospace, monospace"
    fontSize: "11px"
    fontWeight: 400
    lineHeight: 1.4
    fontFeature: "'tnum'"
  code:
    fontFamily: "Geist Mono Variable, SF Mono, JetBrains Mono, ui-monospace, monospace"
    fontSize: "12.5px"
    fontWeight: 400
    lineHeight: "20px"
rounded:
  base: "6px"
  control: "7px"
  field: "10px"
  panel: "18px"
  core: "22px"
  pill: "999px"
spacing:
  gutter: "24px"
  stack-sm: "12px"
  stack-md: "36px"
  column-gap: "64px"
  section: "96px"
  section-lg: "112px"
components:
  button-primary:
    backgroundColor: "{colors.abyss-ink}"
    textColor: "{colors.ice-on-ink}"
    typography: "{typography.label}"
    rounded: "{rounded.control}"
    padding: "0 20px"
    height: "44px"
  button-primary-hover:
    backgroundColor: "{colors.ice-deep}"
    textColor: "{colors.ice-on-ink}"
  join-bar:
    backgroundColor: "{colors.ice-panel}"
    textColor: "{colors.abyss-ink}"
    typography: "{typography.body}"
    rounded: "{rounded.field}"
    padding: "6px"
  copy-field:
    backgroundColor: "{colors.ice-panel}"
    textColor: "{colors.abyss-ink}"
    typography: "{typography.code}"
    rounded: "{rounded.field}"
    padding: "6px 6px 14px"
  ice-core:
    backgroundColor: "{colors.core-ice}"
    textColor: "{colors.abyss-ink}"
    rounded: "{rounded.core}"
  gauge-tip:
    backgroundColor: "{colors.abyss-ink}"
    textColor: "{colors.ice-ground}"
    typography: "{typography.measure}"
    rounded: "{rounded.pill}"
    padding: "0 10px"
    height: "26px"
  nav-tab:
    textColor: "{colors.slate-text}"
    typography: "{typography.label}"
    padding: "8px 12px"
  nav-tab-active:
    textColor: "{colors.abyss-ink}"
  stat-tile:
    textColor: "{colors.abyss-ink}"
    typography: "{typography.stat}"
---

# Design System: Trove

## Overview

**Creative North Star: "The Core Sample"**

Trove draws memory as a core drilled out of a glacier: every belief is a dated layer with its source stamped on it, newer layers sit on top, and nothing is overwritten. The page is lit like a cold lab bench. Ground is ice, ink is abyss blue, glacier blue carries structure, and a single volcanic-ash orange marks the two things that matter in time: what is true now, and what has been superseded. Dates, depths and counts are read off like instrument measurements, in tabular mono on hairline rules.

The world refuses the category default for AI memory tools: a near-black page with a glowing node graph. It also retires Trove's previous look (warm bone and charcoal dashboard, near-black landing, emerald accent) completely. Depth here is physical, not atmospheric: translucent strata, a sleeve highlight, long soft shadows tinted with deep ice. The landing stays in glacial light whatever the dashboard toggle says; the signed-in dashboard inherits the same tokens with restraint and has a polar-night dark mode.

Imagery is code-led. There is no generated or stock imagery: the hero is the live ice core, and the social card (`web/public/og.png`) was rendered by Playwright from a hand-written HTML page in this same world. Two quiet synthesized UI sounds (a tick on the depth gauge, a glint on copy) play only from a user gesture and never under reduced motion.

**Key Characteristics:**
- Cold ice ground, abyss-blue ink, glacier blue for structure, one ash orange for "now" and "superseded".
- Strata: layered bands whose glacier tint deepens with age, separated by glacier hairlines.
- Measurements in Geist Mono with tabular numerals; display in sharpened Geologica; UI in Geist.
- Hairline rules and bordered lists instead of cards in grids.
- Long, soft, ice-tinted ambient shadows; no hard offsets.
- One deep band per page, used as the view from the bottom of the borehole.

## Colors

A cold, low-chroma ice palette with one hot mineral accent held in reserve.

### Primary
- **Abyss Ink** (#0a1c29): all body text, headings, the primary call to action's fill, the gauge tooltip. Also the `--primary` token.
- **Glacier Blue** (#2d6f96): structure. Focus rings, caret, active tab underline, stratum tints (mixed 6 to 33% into the ground), the emphasized phrase in the hero headline, command keywords, MCP verb names.

### Secondary
- **Ice Deep** (#123e5a): the hover state of the primary button, agent names in strata, shadow tint, command arguments.
- **Glacier Soft** (#c9dce8): soft glacier fills where a tint needs to be opaque.

### Tertiary
- **Ash Signal** (#e2552b): the depth-gauge marker, the dot inside the join button, the open FAQ mark, the strike-through and hatch on superseded strata, chart slot reserved for "now".
- **Ash Signal Strong** (#b13d17): ash used as text on light ground (the "Superseded" flag, string literals in the command) where #e2552b is too light to read.

### Neutral
- **Ice Ground** (#eef3f6): page background.
- **Ice Panel** (#f8fbfc): cards, alternate sections, the join bar and copy field.
- **Core Ice** (#f6fafc): the inside of the ice core sleeve.
- **Frost** (#e1e9ee): muted and secondary fills, hover wash on icon buttons.
- **Hairline** (#d2dde4): every border and rule.
- **Field Edge** (#c7d4dc): input borders.
- **Slate Text** (#4f606b): secondary text, captions, ledes.
- **Fault Red** (#c8361f): destructive actions only.
- **Deep Band** (#0c2a3e) with **Band Ice Text** (#e8f1f6), **Band Ice Muted** (#a3bfd0) and **Band Ember** (#ff9a76): the single dark section on the landing (the comparison table). Ember replaces ash orange inside the band.
- **Polar Night** (#071521), **Polar Panel** (#0c1e2c), **Polar Ink** (#e3ecf1), **Polar Glacier** (#5fa8d3), **Polar Signal** (#ff6a3d): the dashboard's dark mode, same roles shifted for contrast.

Charts use their own validated categorical palette in `web/src/lib/viz.ts` (glacial minerals: ice blues, sea glass, iris, one sediment ochre), in a fixed slot order that is never cycled.

### Named Rules
**The One Ash Rule.** Ash orange means "now" or "superseded" and nothing else. It never decorates, never fills a section, and never appears as a chart series colour.

**The Glacial Landing Rule.** The landing carries the light token set in its own scope (`.landing-shell`, `.landing-chrome`) and stays in glacial light even when the dashboard is dark.

## Typography

**Display Font:** Geologica Variable (fallback Geist Variable, system-ui), sharpened with `"SHRP" 40` and stylistic set `ss01`. Every h1 to h3 uses it, set tight with negative tracking.
**Body Font:** Geist Variable (fallback SF Pro Display, Helvetica Neue, system-ui). Plain, precise UI text.
**Label/Mono Font:** Geist Mono Variable (fallback SF Mono, JetBrains Mono, ui-monospace) for every date, depth, count, verb name and shell command, always with tabular numerals.

### Hierarchy
- **Display** (500, clamp(2.5rem, 5vw, 4.4rem), 0.98, -0.04em): the hero headline only; the closing line uses the same voice at clamp(2.2rem, 5vw, 3.8rem).
- **Headline** (500, clamp(1.75rem, 3.4vw, 2.6rem), 1.08, -0.03em): section headings, each phrased as the question the section answers.
- **Title** (500, 1.25rem, -0.02em): step titles and sub-section heads; stratum titles drop to 15px, FAQ questions sit at 18px weight 450.
- **Stat** (500, 28px, 1, -0.03em, tabular): dashboard stat tile values.
- **Body Lead** (400, 17px, 1.625, max ~36rem): section ledes and definitions.
- **Body** (400, 15px, 1.6, max 68ch): step bodies, FAQ answers, table cells.
- **Label** (400, 13px): nav links, form helper lines, footer, stat labels.
- **Measure** (Geist Mono 400, 11 to 12px, tabular): stratum dates, core caption, layer numbers, gauge tooltip.

### Named Rules
**The Measurement Voice Rule.** Anything that is a date, depth, count, layer number, verb or command is set in Geist Mono with tabular numerals; prose is never set in mono. Uppercase tracking (0.06 to 0.08em) is allowed only on these mono measurement labels and table column heads.

## Layout

Content is measured to a column: `max-w-7xl` (80rem), widening to 88rem at the 2xl breakpoint, with 24px side gutters. The landing header uses the same container; the signed-in app bar spans the full window. Sections stack vertically separated by full-width hairline rules, with 96px vertical padding (112px from md). Two-column splits use asymmetric fractional tracks (1fr / 1.05fr in the hero; 0.9/1.1, 0.8/1.2, 0.7/1.3 elsewhere) with a 48 to 64px column gap, collapsing to one column below lg (1024px). The hero core runs the height of the first viewport (468 to 720px) on desktop and a fixed 720px on phones. Lists of facts are bordered rows (definition lists, tool tables, the FAQ), never grids of cards.

## Elevation & Depth

Mostly flat, with tonal layering doing the work: ice ground, then ice panel, then strata tinted by mixing glacier blue into the ground. Shadows are rare, long and soft, with a negative spread and an ice-deep tint, so objects sit in cold light rather than float.

**Shadow Vocabulary**
- **Core sleeve** (`0 0 0 1px var(--border), 0 30px 60px -36px color-mix(in srgb, var(--ice-deep) 55%, transparent), inset 0 1px 0 #ffffff`): the ice core only, with a left highlight and right shade gradient for curvature.
- **Copy field** (`0 0 0 1px var(--border), 0 12px 32px -20px color-mix(in srgb, var(--ice-deep) 40%, transparent)`): the command block.
- **Join bar** (`0 10px 28px -22px var(--ice-deep)`): the email form at rest; on focus it becomes a 3px glacier ring at 18%.

### Named Rules
**The Ambient Ice Rule.** Every shadow is tinted with ice deep, spreads negative and sits low; no neutral black shadows and no hard offset shadows.

## Shapes

Corners grow with the size of the object: 6px base and small icon buttons, 7px for buttons and inputs, 10px for the join bar and copy field, 18px for the steps list, 22px for the ice core, and a full pill only for the gauge tooltip. Borders are 1px hairlines (#d2dde4); strata are separated by glacier hairlines at 22% instead. The depth gauge is drawn from 1.5px ticks and a 2px ash marker ending in an 8px dot. Superseded material is hatched at 135 degrees in ash, and unsourced inference is a fine 7px stipple: texture carries provenance.

## Components

**Primary button.** Abyss fill, ice text, 44px tall, 7px corners, 20px horizontal padding, 14px weight 500. A small ash dot follows the label and grows to 1.5x on hover; hover shifts the fill to ice deep; active scales to 0.98. Focus uses the global 2px glacier outline at 2px offset.

**Join bar.** Email and action in one ice-panel bar with a field-edge border, 10px corners and 6px inner padding; the input is borderless and transparent, 44px tall, 15px text. On focus-within the border turns glacier and a 3px glacier ring at 18% appears. Stacks vertically below sm.

**Copy command.** A file-style ice panel with a header row (label, live "Copied" status in glacier mono, 30px icon button) above a hairline, then the command in 12.5px mono with token colours: keywords glacier, strings ash strong, arguments ice deep, punctuation at 48% ink. On copy only the icon moves (back page slides on, check draws) and the characters run one sheen left to right.

**Ice core (signature).** A 22px-rounded sleeve of core ice holding six strata, newest on top, each with a mono date, a 15px display title, its source (or "Agent inference, no source" with a stipple) and the writing agent. Strata alternate 9% and 16% glacier tints, the oldest at 26%. Superseded strata are hatched in ash, struck through in ash, and keep their text at 62% ink so they stay readable. Layers grow and melt with a 700ms expo-out flex transition.

**Depth gauge (signature).** A 64px vertical rule of ticks (every three days) beside the core. Ticks under the pointer swell outward on a spring; passed ticks fill glacier at 70%; the ash marker sets "as of". A pill tooltip in abyss shows the date. Keyboard operable, with a quiet tick sound only while dragging.

**FAQ accordion.** Bordered rows, 64px minimum question height, 18px display questions at weight 450. The plus mark rotates 135 degrees and turns ash when open; the answer opens on a grid-rows transition and its words settle in from a 4px blur.

**Navigation.** Sticky header at 95% ground with a light backdrop blur and a hairline bottom border; wordmark in 19px display. Tabs are 13px slate labels that turn ink on hover; the active tab carries a 2px glacier underline that slides between tabs on a spring.

**Stat tile.** 13px slate label over a 28px display value with tabular numerals, optional 12px meta line; no box, it sits on the panel it belongs to.

## Do's and Don'ts

### Do:
- **Do** keep ash orange (#e2552b, #b13d17 for text) for "now" and "superseded" only.
- **Do** set dates, counts, depths, verbs and commands in Geist Mono with tabular numerals.
- **Do** separate content with 1px hairlines (#d2dde4) and bordered rows rather than cards.
- **Do** order layered content like the core: newest or rawest on top, tint deepening with age (glacier mixed 6% upward into the ground).
- **Do** show provenance as texture: ash hatch for superseded, stipple for unsourced inference, and keep superseded text readable.
- **Do** tint every shadow with ice deep (#123e5a) and give it a negative spread.
- **Do** phrase section headings as the question the section answers.
- **Do** respect reduced motion: transitions collapse, the intro sweep and the sounds do not run.

### Don't:
- **Don't** build a near-black page with a glowing node graph; that is the category default this world refuses.
- **Don't** bring back the retired look: warm bone and charcoal surfaces or an emerald accent.
- **Don't** use ash orange as a chart series colour, a section fill or decoration.
- **Don't** use more than one deep band (#0c2a3e) on a page.
- **Don't** put small uppercase eyebrow labels above section headings.
- **Don't** use hard offset or neutral black shadows.
- **Don't** let the landing follow the dashboard's dark toggle.
