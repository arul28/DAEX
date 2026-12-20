import { useMemo, useState } from "react";
import { CaretDown, CaretRight, Monitor } from "@phosphor-icons/react";
import { parseLiveScreenRecapLines } from "./liveScreenRecap";

/**
 * Grouped collapsible recap of screen actions performed during a Scout's
 * Live Screen session (Chat Style 2). Keeps long voice sessions clean in
 * scrollback while preserving full action history one click away.
 */
export function LiveScreenRecapCard({
  message,
  detail,
}: {
  message: string;
  detail?: unknown;
}) {
  const items = useMemo(() => parseLiveScreenRecapLines(detail), [detail]);
  // Auto-open short 1–2 action recaps; keep longer 3+ action sessions tidy by default.
  const [expanded, setExpanded] = useState(() => items.length > 0 && items.length <= 2);

  return (
    <div
      className="ade-live-recap"
      data-expanded={expanded ? "true" : undefined}
      data-testid="live-screen-recap"
    >
      <button
        type="button"
        className="ade-live-recap-head"
        disabled={items.length === 0}
        aria-expanded={items.length > 0 ? expanded : undefined}
        onClick={() => {
          if (items.length > 0) setExpanded((prev) => !prev);
        }}
      >
        <Monitor size={13} weight="duotone" className="ade-live-recap-icon" aria-hidden />
        <span className="ade-live-recap-title">{message}</span>
        {items.length > 0 ? (
          <span className="ade-live-recap-chevron" aria-hidden>
            {expanded ? <CaretDown size={12} /> : <CaretRight size={12} />}
          </span>
        ) : null}
      </button>
      {expanded && items.length > 0 ? (
        <ul className="ade-live-recap-list">
          {items.map((line, index) => (
            <li key={`${index}:${line.slice(0, 32)}`} className="ade-live-recap-item">
              {line}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
