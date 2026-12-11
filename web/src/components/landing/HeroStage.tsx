import { type FocusEvent, type KeyboardEvent, useRef, useState } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { Check, FileText } from "lucide-react";
import { playTick } from "@/components/bencho/sounds";
import { EdgeGlowFrame } from "@/components/landing/EdgeGlowFrame";
import { CLAUDE_PATH } from "@/lib/brandIcons";
import "./landing.css";

type AgentId = "claude" | "cursor" | "codex";

type Scenario = {
  id: string;
  topic: string;
  fromAgent: string;
  fromId: AgentId;
  toAgent: string;
  toId: AgentId;
  live: string;
  replaced: string;
  source: string;
};

const EASE = [0.22, 1, 0.36, 1] as const;

// OpenAI 2025 symbol (viewBox 0 0 20 20), matching AgentLogos.tsx.
const OPENAI_PATH =
  "M11.248 18.25q-.825 0-1.568-.314a4.3 4.3 0 0 1-1.32-.874 4 4 0 0 1-1.304.214 4 4 0 0 1-2.046-.544 4.27 4.27 0 0 1-1.518-1.485 4 4 0 0 1-.56-2.095q0-.48.131-1.04A4.4 4.4 0 0 1 2.04 10.71a4.07 4.07 0 0 1 .017-3.4 4.2 4.2 0 0 1 1.056-1.418 3.8 3.8 0 0 1 1.6-.842 3.9 3.9 0 0 1 .76-1.683q.593-.759 1.451-1.188a4.04 4.04 0 0 1 1.832-.429q.825 0 1.567.313.742.314 1.32.875a4 4 0 0 1 1.304-.215q1.106 0 2.046.545a4.14 4.14 0 0 1 1.501 1.485q.578.941.578 2.095 0 .48-.132 1.04.66.61 1.023 1.419.363.792.363 1.666 0 .892-.38 1.717a4.3 4.3 0 0 1-1.072 1.435 3.8 3.8 0 0 1-1.584.825 3.8 3.8 0 0 1-.775 1.683 4.06 4.06 0 0 1-1.436 1.188 4.04 4.04 0 0 1-1.832.429m-4.076-2.062q.825 0 1.435-.347l3.103-1.782a.36.36 0 0 0 .164-.313v-1.42L7.881 14.62a.67.67 0 0 1-.726 0l-3.118-1.798a.5.5 0 0 1-.017.115v.198q0 .841.396 1.551.413.693 1.139 1.089a3.2 3.2 0 0 0 1.617.412m.165-2.69a.4.4 0 0 0 .181.05q.083 0 .165-.05l1.238-.71-3.977-2.31a.7.7 0 0 1-.363-.643v-3.58q-.825.362-1.32 1.122a2.9 2.9 0 0 0-.495 1.65q0 .809.413 1.55.412.743 1.072 1.123zm3.91 3.663q.875 0 1.585-.396a2.96 2.96 0 0 0 1.534-2.64v-3.564a.32.32 0 0 0-.165-.297l-1.254-.726v4.604a.7.7 0 0 1-.363.643l-3.119 1.799a3 3 0 0 0 1.783.577m.627-6.039V8.878L10.01 7.822 8.129 8.878v2.244l1.881 1.056zM7.057 5.859a.7.7 0 0 1 .363-.644l3.119-1.798a3 3 0 0 0-1.782-.578q-.874 0-1.584.396A2.96 2.96 0 0 0 6.05 4.324a3.07 3.07 0 0 0-.396 1.551v3.547q0 .199.165.314l1.237.726zm8.383 7.887q.825-.364 1.303-1.123.495-.758.495-1.65a3.15 3.15 0 0 0-.412-1.55q-.413-.743-1.073-1.123l-3.086-1.782q-.099-.065-.181-.049a.3.3 0 0 0-.165.05l-1.238.692 3.993 2.327a.6.6 0 0 1 .264.264.64.64 0 0 1 .1.363zm-3.317-8.382a.63.63 0 0 1 .726 0l3.135 1.831v-.297q0-.792-.396-1.501a2.86 2.86 0 0 0-1.105-1.155q-.71-.43-1.65-.43-.825 0-1.436.347L8.294 5.941a.36.36 0 0 0-.165.314v1.418z";

const SCENARIOS: readonly Scenario[] = [
  {
    id: "deploys",
    topic: "Deploys",
    fromAgent: "Claude",
    fromId: "claude",
    toAgent: "Cursor",
    toId: "cursor",
    live: "Migrations freeze Thursdays at 6pm UTC.",
    replaced: "Deploys open until Friday 5pm.",
    source: "From eng sync · Mar 21",
  },
  {
    id: "retries",
    topic: "Retries",
    fromAgent: "Claude",
    fromId: "claude",
    toAgent: "Codex",
    toId: "codex",
    live: "Verify signature and deduplicate Stripe retries.",
    replaced: "Process webhooks inline without deduplication.",
    source: "From payments doc · Mar 14",
  },
  {
    id: "latency",
    topic: "Latency",
    fromAgent: "Cursor",
    fromId: "cursor",
    toAgent: "Claude",
    toId: "claude",
    live: "Missing org index caused the latency spike.",
    replaced: "Blamed Redis pool saturation.",
    source: "From incident review · Mar 18",
  },
];

function AgentIcon({ id }: { id: AgentId }) {
  if (id === "claude") {
    return (
      <svg viewBox="0 0 24 24" className="size-3.5 shrink-0 fill-current" aria-hidden="true">
        <path d={CLAUDE_PATH} />
      </svg>
    );
  }
  if (id === "codex") {
    return (
      <svg viewBox="0 0 20 20" className="size-3.5 shrink-0 fill-current" aria-hidden="true">
        <path d={OPENAI_PATH} />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 24 24" className="size-3.5 shrink-0" aria-hidden="true">
      <path
        d="M12 2L20.66 7V17L12 22L3.34 17V7L12 2Z"
        fill="currentColor"
        fillOpacity="0.16"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
      <path d="M12 2L20.66 7L12 12L3.34 7L12 2Z" fill="currentColor" fillOpacity="0.4" />
      <path d="M12 12L20.66 7V17L12 22V12Z" fill="currentColor" fillOpacity="0.88" />
    </svg>
  );
}

export function HeroStage() {
  const reduceMotion = useReducedMotion();
  const [activeIndex, setActiveIndex] = useState(0);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const scenario = SCENARIOS[activeIndex];
  const isPaused = hovered || focused;

  const selectScenario = (index: number, focusTab = false) => {
    if (index === activeIndex) return;
    setActiveIndex(index);
    playTick(0.45);
    if (focusTab) {
      tabRefs.current[index]?.focus();
    }
  };

  const onTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.key === "ArrowRight") {
      event.preventDefault();
      selectScenario((index + 1) % SCENARIOS.length, true);
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      selectScenario((index - 1 + SCENARIOS.length) % SCENARIOS.length, true);
    } else if (event.key === "Home") {
      event.preventDefault();
      selectScenario(0, true);
    } else if (event.key === "End") {
      event.preventDefault();
      selectScenario(SCENARIOS.length - 1, true);
    }
  };

  const onFocusCapture = (event: FocusEvent<HTMLDivElement>) => {
    const target = event.target;
    if (target instanceof HTMLElement && target.matches(":focus-visible")) {
      setFocused(true);
    }
  };

  const onBlurCapture = (event: FocusEvent<HTMLDivElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      setFocused(false);
    }
  };

  return (
    <div className="mx-auto w-full max-w-[760px]">
      <EdgeGlowFrame radius={14} edge={32} glow={60}>
        <div
          onMouseEnter={() => setHovered(true)}
          onMouseLeave={() => setHovered(false)}
          onFocusCapture={onFocusCapture}
          onBlurCapture={onBlurCapture}
          className="specular-edge overflow-hidden rounded-[14px] border border-[var(--border)] bg-[#0b0e14]/92 backdrop-blur-md shadow-[0_32px_90px_-42px_rgba(0,0,0,0.95)]"
        >
          {/* Top Threadline Handoff Rail */}
          <div className="flex h-12 items-center border-b border-[var(--border)]/75 px-4 sm:px-7">
            <div className="flex shrink-0 items-center gap-2 text-[12px] sm:text-[12.5px]">
              <span className="text-foreground/85">
                <AgentIcon id={scenario.fromId} />
              </span>
              <span className="whitespace-nowrap">
                <span className="text-muted-foreground">Saved · </span>
                <span className="font-medium text-foreground">{scenario.fromAgent}</span>
              </span>
            </div>

            {/* Single threadline hairline + emerald trace + glowing pinpoint bead */}
            <div aria-hidden="true" className="relative mx-3 flex h-5 flex-1 items-center sm:mx-6">
              <span className="h-px w-full bg-[rgba(236,235,229,0.14)]" />
              <span className="pointer-events-none absolute inset-x-0 top-1/2 h-px -translate-y-1/2 overflow-hidden">
                <motion.span
                  key={`trace-${scenario.id}`}
                  initial={reduceMotion ? false : { scaleX: 0, opacity: 0.45 }}
                  animate={{ scaleX: 1, opacity: 1 }}
                  transition={{ duration: 0.55, ease: EASE }}
                  className="block h-full w-full origin-left bg-gradient-to-r from-[#10b981]/10 via-[#10b981]/50 to-[#10b981]/85"
                />
              </span>
              <motion.span
                key={`bead-${scenario.id}`}
                initial={reduceMotion ? false : { x: "-100%" }}
                animate={{ x: "0%" }}
                transition={{ duration: 0.55, ease: EASE }}
                className="pointer-events-none absolute inset-0 flex items-center justify-end"
              >
                <span className="size-[5px] rounded-full bg-[#34d399] shadow-[0_0_8px_2px_rgba(16,185,129,0.8),0_0_18px_4px_rgba(16,185,129,0.34)]" />
              </motion.span>
            </div>

            <div className="flex shrink-0 items-center gap-2 text-[12px] sm:text-[12.5px]">
              <span className="text-foreground/85">
                <AgentIcon id={scenario.toId} />
              </span>
              <span className="whitespace-nowrap">
                <span className="text-muted-foreground">Recalled · </span>
                <span className="font-medium text-foreground">{scenario.toAgent}</span>
              </span>
            </div>
          </div>

          {/* Center Living Memory Stage */}
          <div
            id={`hero-panel-${scenario.id}`}
            role="tabpanel"
            aria-labelledby={`hero-tab-${scenario.id}`}
            className="flex min-h-[114px] flex-col justify-center px-5 py-6 text-left sm:min-h-[118px] sm:px-7 sm:py-6"
          >
            <AnimatePresence mode="wait" initial={false}>
              <motion.div
                key={scenario.id}
                initial={reduceMotion ? false : { opacity: 0, y: 5 }}
                animate={{ opacity: 1, y: 0 }}
                exit={reduceMotion ? undefined : { opacity: 0, y: -4 }}
                transition={{ duration: 0.22, ease: EASE }}
              >
                <div className="flex items-start gap-2.5">
                  <Check
                    className="mt-[5px] size-4 shrink-0 text-[var(--signal)]"
                    strokeWidth={2.25}
                    aria-hidden="true"
                  />
                  <p className="font-display text-[18px] font-medium leading-snug tracking-[-0.02em] text-foreground sm:text-[21px]">
                    {scenario.live}
                  </p>
                </div>

                <p className="mt-2.5 flex flex-wrap items-baseline gap-x-2 gap-y-0.5 pl-[26px]">
                  <span className="text-[12px] font-medium text-[var(--ash)]">Replaced</span>
                  <span className="text-[13.5px] leading-relaxed text-muted-foreground/85 line-through decoration-[var(--ash)]/55">
                    {scenario.replaced}
                  </span>
                </p>
              </motion.div>
            </AnimatePresence>
          </div>

          {/* Bottom Provenance & Topic Strip */}
          <div className="flex min-h-11 flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t border-[var(--border)]/75 bg-[#080a0f]/55 px-4 py-2 sm:h-11 sm:flex-nowrap sm:px-7 sm:py-0">
            <div className="flex min-w-0 items-center gap-2 text-[12.5px] text-muted-foreground">
              <FileText className="size-[13px] shrink-0 text-muted-foreground/80" aria-hidden="true" />
              <span className="truncate">{scenario.source}</span>
            </div>

            <div
              role="tablist"
              aria-label="Memory topics"
              className="flex shrink-0 items-center gap-4 sm:gap-5"
            >
              {SCENARIOS.map((item, index) => {
                const selected = index === activeIndex;
                return (
                  <button
                    key={item.id}
                    ref={(el) => {
                      tabRefs.current[index] = el;
                    }}
                    id={`hero-tab-${item.id}`}
                    role="tab"
                    type="button"
                    aria-selected={selected}
                    aria-controls={`hero-panel-${item.id}`}
                    tabIndex={selected ? 0 : -1}
                    onClick={() => selectScenario(index)}
                    onKeyDown={(e) => onTabKeyDown(e, index)}
                    className={`relative py-1 text-[12.5px] font-medium transition-colors focus-visible:outline-offset-4 ${
                      selected
                        ? "text-foreground"
                        : "text-muted-foreground/75 hover:text-foreground/90"
                    }`}
                  >
                    {item.topic}
                    {selected ? (
                      <span
                        aria-hidden="true"
                        className="pointer-events-none absolute inset-x-0 bottom-0 h-[1.5px] overflow-hidden rounded-full bg-[var(--signal)]/35"
                      >
                        {reduceMotion ? (
                          <span className="block h-full w-full bg-[var(--signal)]" />
                        ) : (
                          <span
                            key={`progress-${scenario.id}`}
                            onAnimationEnd={() => {
                              if (reduceMotion) return;
                              setActiveIndex((prev) => (prev + 1) % SCENARIOS.length);
                            }}
                            style={{ animationPlayState: isPaused ? "paused" : "running" }}
                            className="hero-topic-progress block h-full w-full bg-[var(--signal)]"
                          />
                        )}
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </EdgeGlowFrame>
    </div>
  );
}
