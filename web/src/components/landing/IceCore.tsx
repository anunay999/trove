import { useEffect, useRef, useState } from "react";
import { useReducedMotion } from "motion/react";
import { FileText, Sparkles } from "lucide-react";
import { DepthGauge } from "@/components/bencho/DepthGauge";
import "./ice-core.css";

/**
 * The hero: a core sample of one person's agent memory.
 *
 * Newest layer on top, each stamped with the agent that wrote it and the source
 * it cites. The depth gauge beside it sets "as of": drag down and the layers
 * written after that date melt away, and a belief that was later superseded
 * comes back as the live one. That is Trove's asOf, made physical.
 *
 * The memories are sample data and say so.
 */
const START = Date.UTC(2026, 8, 1); // 1 Sep 2026
const DAY = 86_400_000;
const dayOf = (y: number, m: number, d: number) => Math.round((Date.UTC(y, m - 1, d) - START) / DAY);
const TODAY = dayOf(2026, 12, 11);
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const fmt = (day: number) => {
  const d = new Date(START + day * DAY);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
};

type Layer = {
  id: string;
  day: number;
  title: string;
  agent: string;
  source: string | null;
  /** Day this belief was superseded, if it was. */
  supersededOn?: number;
  h: number;
};

const LAYERS: Layer[] = [
  { id: "refund-14", day: dayOf(2026, 12, 10), title: "Annual plans are refundable within 14 days", agent: "Claude Code", source: "pricing-call.md · span 3", h: 1.15 },
  { id: "port", day: dayOf(2026, 12, 4), title: "The payments service listens on 8443", agent: "Cursor", source: "infra/README.md · line 12", h: 0.85 },
  { id: "inbox", day: dayOf(2026, 11, 21), title: "Support owns the help inbox, not success", agent: "Codex", source: "ops-sync transcript · span 7", h: 1 },
  { id: "pnpm", day: dayOf(2026, 11, 2), title: "The web repo prefers pnpm", agent: "Claude", source: null, h: 0.8 },
  { id: "refund-30", day: dayOf(2026, 10, 2), title: "Annual plans are refundable within 30 days", agent: "Claude Code", source: "billing-faq.md · span 2", supersededOn: dayOf(2026, 12, 10), h: 1.05 },
  { id: "monthly", day: dayOf(2026, 9, 14), title: "We bill monthly, not annually", agent: "Cursor", source: "billing-spec.md · span 1", h: 1.2 },
];

const isMonthStart = (day: number) => {
  const d = new Date(START + day * DAY).getUTCDate();
  return d <= 3;
};

export function IceCore() {
  // Strata stack their lines on a phone, so the core grows taller there.
  const [narrow, setNarrow] = useState(() => window.matchMedia("(max-width: 640px)").matches);
  useEffect(() => {
    const mq = window.matchMedia("(max-width: 640px)");
    const on = () => setNarrow(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  // On a desktop the core runs the height of the first viewport, under the header and caption.
  const [vh, setVh] = useState(() => window.innerHeight);
  useEffect(() => {
    const on = () => setVh(window.innerHeight);
    window.addEventListener("resize", on);
    return () => window.removeEventListener("resize", on);
  }, []);
  const height = narrow ? 720 : Math.round(Math.min(720, Math.max(468, vh - 250)));
  const [asOf, setAsOf] = useState(TODAY);
  const touched = useRef(false);
  const reduceMotion = useReducedMotion();

  // One authored moment: once, the marker sinks to late October and rises
  // back to today, so the superseded refund rule surfaces and retires again.
  useEffect(() => {
    if (reduceMotion) return;
    const timers = [
      window.setTimeout(() => { if (!touched.current) setAsOf(dayOf(2026, 10, 24)); }, 1600),
      window.setTimeout(() => { if (!touched.current) setAsOf(TODAY); }, 4200),
    ];
    return () => timers.forEach(clearTimeout);
  }, [reduceMotion]);

  const visible = (layer: Layer) => layer.day <= asOf;
  const live = LAYERS.filter(visible);
  const isNow = asOf >= TODAY;

  return (
    <figure className="core-wrap" aria-label="Sample memory, shown as a core sample">
      <figcaption className="core-cap">
        <span className="core-cap-k">Sample memory</span>
        <span className="core-cap-v" aria-live="polite">
          {isNow ? "as of today" : `as of ${fmt(asOf)}`}
          <span className="core-cap-n">{live.length} layers</span>
        </span>
      </figcaption>
      <div className="core-row">
        <div className="core" style={{ height }}>
          <ol className="core-strata">
            {/* Clear ice where later layers have not been laid down yet. */}
            <li
              aria-hidden
              className="core-void"
              style={{ flexGrow: LAYERS.filter((l) => !visible(l)).reduce((sum, l) => sum + l.h, 0) }}
            >
              {!isNow ? <span>Not yet written on {fmt(asOf)}</span> : null}
            </li>
            {LAYERS.map((layer) => {
              const shown = visible(layer);
              const retired = layer.supersededOn != null && asOf >= layer.supersededOn;
              return (
                <li
                  key={layer.id}
                  className="stratum"
                  data-shown={shown || undefined}
                  data-retired={retired || undefined}
                  data-inferred={!layer.source || undefined}
                  style={{ flexGrow: shown ? layer.h * (narrow && layer.supersededOn ? 1.4 : 1) : 0.0001 }}
                  aria-hidden={!shown}
                >
                  <div className="stratum-in">
                    <span className="stratum-date">{fmt(layer.day)}</span>
                    <span className="stratum-title">{layer.title}</span>
                    <span className="stratum-meta">
                      {layer.source ? (
                        <><FileText aria-hidden className="size-3" />{layer.source}</>
                      ) : (
                        <><Sparkles aria-hidden className="size-3" />Agent inference, no source</>
                      )}
                      <span className="stratum-agent">{layer.agent}</span>
                    </span>
                    {retired ? <span className="stratum-flag">Superseded {fmt(layer.supersededOn!)}</span> : null}
                  </div>
                </li>
              );
            })}
          </ol>
        </div>
        <DepthGauge
          days={TODAY}
          value={asOf}
          height={height}
          onChange={(day) => { touched.current = true; setAsOf(day); }}
          labelFor={fmt}
          isMajor={isMonthStart}
        />
      </div>
      <p className="core-hint">Drag the gauge down to see what your agents believed on an earlier date.</p>
    </figure>
  );
}
