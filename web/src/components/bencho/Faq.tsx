import { type CSSProperties, useState } from "react";
import { Plus } from "lucide-react";
import "./bencho.css";

/**
 * Bencho's FAQ accordion: hairlines, no boxes. The answer row eases from 0fr
 * to 1fr and its words rise in one after another; the plus turns into a cross.
 *
 * Answers stay in the DOM while closed (collapsed, not unmounted), so the full
 * text is always in the page for search engines and screen-reader search.
 */
export function Faq({ items }: { items: readonly { q: string; a: string }[] }) {
  const [open, setOpen] = useState<number>(0);

  return (
    <div className="fqa">
      {items.map((it, i) => {
        const on = open === i;
        return (
          <div key={it.q} className="fqa-item" data-open={on || undefined}>
            <h3 className="fqa-h">
              <button
                type="button"
                className="fqa-q"
                aria-expanded={on}
                aria-controls={`faq-a-${i}`}
                id={`faq-q-${i}`}
                onClick={() => setOpen(on ? -1 : i)}
              >
                <span>{it.q}</span>
                <Plus className="fqa-mark" size={18} strokeWidth={1.75} aria-hidden="true" />
              </button>
            </h3>
            <div className="fqa-a" id={`faq-a-${i}`} role="region" aria-labelledby={`faq-q-${i}`}>
              <div>
                <p>
                  {it.a.split(" ").map((w, k) => (
                    <span key={k} style={{ "--k": k } as CSSProperties}>{w} </span>
                  ))}
                </p>
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}
