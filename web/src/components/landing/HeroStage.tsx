import { type FocusEvent, type RefObject, useEffect, useRef, useState } from "react";
import { useReducedMotion } from "motion/react";
import { playTick } from "@/components/bencho/sounds";
import {
  MemorySphere,
  type MemoryStorySpec,
  type SphereShape,
} from "@/components/landing/MemorySphere";
import "./landing.css";

const STORY_DURATION_MS = 5500;

const SPHERE_SHAPES: ReadonlyArray<{ id: SphereShape; label: string }> = [
  { id: "globe", label: "Constellation" },
  { id: "sphere", label: "Sphere" },
  { id: "ring", label: "Ring" },
];

const MEMORY_STORIES: readonly MemoryStorySpec[] = [
  {
    id: "deploys",
    tabLabel: "Deploys",
    hub: {
      sphereDir: [-0.48, 0.08, 0.87],
      ringAngle: 2.52,
      ringLift: 0.02,
      label: "Deploy policy",
      placement: "below",
    },
    live: {
      sphereDir: [0.06, 0.44, 0.89],
      ringAngle: -1.32,
      ringLift: 0.05,
      label: "Freeze Thu 6pm",
      placement: "above",
    },
    source: {
      sphereDir: [0.58, 0.1, 0.81],
      ringAngle: -0.28,
      ringLift: 0.02,
      label: "eng sync",
      placement: "below",
    },
    superseded: {
      sphereDir: [0.16, -0.44, 0.88],
      ringAngle: 1.24,
      ringLift: -0.04,
      label: "Fri 5pm",
      placement: "below",
    },
  },
  {
    id: "retries",
    tabLabel: "Retries",
    hub: {
      sphereDir: [-0.5, -0.1, 0.86],
      ringAngle: 2.66,
      ringLift: -0.02,
      label: "Stripe webhooks",
      placement: "below",
    },
    live: {
      sphereDir: [0.02, 0.4, 0.92],
      ringAngle: -1.48,
      ringLift: 0.05,
      label: "Deduplicate retries",
      placement: "above",
    },
    source: {
      sphereDir: [0.56, 0.14, 0.82],
      ringAngle: -0.36,
      ringLift: 0.02,
      label: "payments doc",
      placement: "below",
    },
    superseded: {
      sphereDir: [0.16, -0.45, 0.88],
      ringAngle: 1.32,
      ringLift: -0.04,
      label: "Inline webhook",
      placement: "below",
    },
  },
  {
    id: "latency",
    tabLabel: "Latency",
    hub: {
      sphereDir: [-0.46, 0.24, 0.85],
      ringAngle: 2.4,
      ringLift: 0.04,
      label: "API latency",
      placement: "above",
    },
    live: {
      sphereDir: [0.12, 0.04, 0.99],
      ringAngle: 1.62,
      ringLift: 0.03,
      label: "Missing org index",
      placement: "above",
    },
    source: {
      sphereDir: [0.54, -0.26, 0.8],
      ringAngle: 0.42,
      ringLift: -0.02,
      label: "incident review",
      placement: "below",
    },
    superseded: {
      sphereDir: [-0.26, -0.44, 0.86],
      ringAngle: -1.08,
      ringLift: -0.04,
      label: "Redis pool",
      placement: "below",
    },
  },
];

export function HeroStage({
  listenRef,
}: {
  listenRef: RefObject<HTMLElement | null>;
}) {
  const reduceMotion = useReducedMotion();
  const stageRef = useRef<HTMLDivElement>(null);
  const [shape, setShape] = useState<SphereShape>("sphere");
  const [storyIndex, setStoryIndex] = useState(0);
  const [paused, setPaused] = useState(false);

  const story = MEMORY_STORIES[storyIndex];

  useEffect(() => {
    if (reduceMotion || paused) return;
    const id = window.setInterval(() => {
      setStoryIndex((prev) => (prev + 1) % MEMORY_STORIES.length);
    }, STORY_DURATION_MS);
    return () => window.clearInterval(id);
  }, [paused, reduceMotion]);

  const selectStory = (idx: number) => {
    if (idx === storyIndex) return;
    setStoryIndex(idx);
    playTick(0.45);
  };

  const selectShape = (next: SphereShape) => {
    if (next === shape) return;
    setShape(next);
    playTick(0.45);
  };

  const handleBlur = (e: FocusEvent<HTMLDivElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
      setPaused(false);
    }
  };

  return (
    <div
      ref={stageRef}
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={handleBlur}
      className="relative mx-auto flex w-full max-w-[660px] flex-col items-center"
    >
      {/* Sleek geometry morph pill subtly tucked near top-right of the sphere */}
      <div
        role="group"
        aria-label="Hero sphere geometry"
        className="absolute right-1 top-1 z-20 inline-flex items-center rounded-full border border-[var(--border)] bg-[#080a0f]/75 p-0.5 opacity-60 backdrop-blur-xs transition-opacity hover:opacity-100 focus-within:opacity-100"
      >
        {SPHERE_SHAPES.map((opt) => {
          const active = shape === opt.id;
          return (
            <button
              key={opt.id}
              type="button"
              aria-pressed={active}
              onClick={() => selectShape(opt.id)}
              className={`rounded-full px-2.5 py-0.5 font-mono text-[10.5px] transition-colors ${
                active
                  ? "bg-[var(--signal)]/16 text-[var(--signal-strong)]"
                  : "text-muted-foreground/80 hover:text-foreground"
              }`}
            >
              {opt.label}
            </button>
          );
        })}
      </div>

      {/* Containerless, borderless 3D Living MemorySphere floating in obsidian space */}
      <div
        role="img"
        aria-label={`Interactive 3D memory sphere showing ${story.hub.label} updated to ${story.live.label} cited from ${story.source.label}, replacing ${story.superseded.label}.`}
        className="relative w-full"
      >
        <MemorySphere
          shape={shape}
          story={story}
          listenRef={listenRef}
          className="h-[410px] w-full sm:h-[470px] lg:h-[520px]"
        />
      </div>

      {/* Whisper-quiet unboxed story switcher directly underneath */}
      <div
        role="group"
        aria-label="Example memory paths"
        className="mt-1 flex items-center justify-center gap-6 text-[11.5px] tracking-[-0.01em]"
      >
        {MEMORY_STORIES.map((item, idx) => {
          const active = idx === storyIndex;
          return (
            <button
              key={item.id}
              type="button"
              aria-pressed={active}
              onClick={() => selectStory(idx)}
              className={`inline-flex items-center gap-1.5 border-0 bg-transparent px-0.5 py-1 transition-colors focus-visible:outline-offset-4 ${
                active
                  ? "text-foreground/92"
                  : "text-muted-foreground/55 hover:text-foreground/80"
              }`}
            >
              <span
                aria-hidden="true"
                className={`size-1.5 rounded-full transition-all duration-300 ${
                  active
                    ? "bg-[var(--signal-strong)] shadow-[0_0_8px_rgba(52,211,153,0.85)]"
                    : "bg-foreground/22"
                }`}
              />
              <span>{item.tabLabel}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
