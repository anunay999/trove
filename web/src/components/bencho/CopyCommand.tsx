import { type CSSProperties, useEffect, useRef, useState } from "react";
import { playGlint } from "./sounds";
import "./bencho.css";

/**
 * Bencho's Copy field (Code view), set to a shell command.
 *
 * Only the icon moves: the back page slides onto the front, the pair fades,
 * and a check draws itself. The command answers with one sheen, left to right.
 * Copying is done forty times a day; its answer stays small.
 */
type Tok = "" | "k" | "s" | "a" | "p";

export function CopyCommand({ label, command, tokens }: {
  label: string;
  /** What lands on the clipboard. */
  command: string;
  /** The same command as coloured runs, one array per displayed line. */
  tokens: [string, Tok][][];
}) {
  const [done, setDone] = useState(false);
  const timers = useRef<number[]>([]);
  useEffect(() => () => timers.current.forEach(clearTimeout), []);

  const copy = () => {
    if (done) return;
    navigator.clipboard?.writeText(command).catch(() => undefined);
    playGlint(0.8);
    setDone(true);
    timers.current.push(window.setTimeout(() => setDone(false), 1500));
  };

  // Each character's place in the whole command, so the sheen runs left to right across lines.
  const offsets = tokens.map((line, li) =>
    line.map((_, ti) =>
      tokens.slice(0, li).flat().reduce((sum, [t]) => sum + t.length, 0) +
      line.slice(0, ti).reduce((sum, [t]) => sum + t.length, 0),
    ),
  );
  return (
    <div className="cpy" data-done={done || undefined}>
      <div className="cpy-head">
        <span className="cpy-file">{label}</span>
        <span className="cpy-status" aria-live="polite">{done ? "Copied" : ""}</span>
        <button type="button" className="cpy-btn" aria-label={done ? "Copied" : `Copy ${label} command`} onClick={copy}>
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor"
            strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <g className="cpy-pages">
              <rect x="8" y="8" width="14" height="14" rx="2" />
              <path className="cpy-back" d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
            </g>
            <path className="cpy-tick" d="M20 6 9 17l-5-5" pathLength={1} strokeWidth="2.4" />
          </svg>
        </button>
      </div>
      <pre className="cpy-lines" aria-label={command}>
        {tokens.map((line, li) => (
          <div key={li} className="cpy-ln" aria-hidden="true">
            {line.map(([text, tok], ti) => (
              <span key={ti} data-tok={tok || undefined}>
                {[...text].map((ch, k) => (
                  <span key={k} className="cpy-ch" style={{ "--i": (offsets[li][ti] + k) * 0.35 } as CSSProperties}>{ch}</span>
                ))}
              </span>
            ))}
          </div>
        ))}
      </pre>
    </div>
  );
}
