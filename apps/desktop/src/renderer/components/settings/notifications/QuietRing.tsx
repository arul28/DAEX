import { useRef, useState, type KeyboardEvent, type PointerEvent } from "react";

const DAY = 1440;
const R = 74;
const STEP = 30;

const wrap = (minute: number) => ((minute % DAY) + DAY) % DAY;
/** Midnight at the top, clockwise. */
const at = (minute: number, radius: number) => {
  const angle = (minute / DAY) * 2 * Math.PI - Math.PI / 2;
  return { x: 100 + radius * Math.cos(angle), y: 100 + radius * Math.sin(angle) };
};

export function clockWords(minute: number): string {
  const safe = wrap(minute);
  return new Date(2000, 0, 1, Math.floor(safe / 60), safe % 60).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

/** "18", or "6 PM" where the clock has twelve hours. */
const hourLabel = (hour: number) => new Date(2000, 0, 1, hour).toLocaleTimeString([], { hour: "numeric" }).replace(/^0(?=\d)/, "");

/** Whether a minute of the day is inside a window that may pass midnight. */
export function inWindow(minute: number, start: number, end: number): boolean {
  return start === end ? false : start < end ? minute >= start && minute < end : minute >= start || minute < end;
}

/**
 * The day as a ring with the quiet part on it. Drag either end, or use the
 * arrow keys. A drag shows as you move and saves once, when you let go.
 */
export function QuietRing({ start, end, on, disabled, onChange }: {
  start: number;
  end: number;
  on: boolean;
  disabled: boolean;
  onChange: (next: { start: number; end: number }) => void;
}) {
  const svg = useRef<SVGSVGElement>(null);
  const [drag, setDrag] = useState<{ which: "start" | "end"; start: number; end: number } | null>(null);
  const shown = drag ?? { start, end };
  const length = wrap(shown.end - shown.start);
  const from = at(shown.start, R);
  const to = at(shown.end, R);
  const locked = disabled || !on;

  const minuteAt = (event: PointerEvent) => {
    const box = svg.current!.getBoundingClientRect();
    const angle = Math.atan2(event.clientY - box.top - box.height / 2, event.clientX - box.left - box.width / 2);
    return wrap(Math.round((((angle + Math.PI / 2) / (2 * Math.PI)) * DAY) / STEP) * STEP);
  };
  const move = (event: PointerEvent) => {
    if (!drag) return;
    const minute = minuteAt(event);
    // The two ends never meet: that would be a quiet time of nothing.
    if (minute === (drag.which === "start" ? drag.end : drag.start)) return;
    setDrag({ ...drag, [drag.which]: minute });
  };
  const drop = () => {
    if (!drag) return;
    setDrag(null);
    if (drag.start !== start || drag.end !== end) onChange({ start: drag.start, end: drag.end });
  };
  const key = (which: "start" | "end") => (event: KeyboardEvent) => {
    const by = event.key === "ArrowRight" || event.key === "ArrowUp" ? STEP : event.key === "ArrowLeft" || event.key === "ArrowDown" ? -STEP : 0;
    if (!by || locked) return;
    event.preventDefault();
    let next = wrap((which === "start" ? start : end) + by);
    if (next === (which === "start" ? end : start)) next = wrap(next + by);
    onChange(which === "start" ? { start: next, end } : { start, end: next });
  };

  return (
    <svg
      ref={svg}
      viewBox="0 0 200 200"
      className="ade-quiet-ring"
      data-on={on}
      role="group"
      aria-label="Quiet hours on a 24-hour ring"
      onPointerMove={move}
      onPointerUp={drop}
      onPointerCancel={() => setDrag(null)}
    >
      <circle cx="100" cy="100" r={R} className="ade-quiet-day" />
      <path d={`M${from.x} ${from.y}A${R} ${R} 0 ${length > DAY / 2 ? 1 : 0} 1 ${to.x} ${to.y}`} className="ade-quiet-arc" />
      {[0, 6, 12, 18].map((hour) => {
        const spot = at(hour * 60, 50);
        return <text key={hour} x={spot.x} y={spot.y + 4} textAnchor="middle" className="ade-quiet-hour">{hourLabel(hour)}</text>;
      })}
      {(["start", "end"] as const).map((which) => {
        const spot = which === "start" ? from : to;
        const minute = shown[which];
        return (
          <circle
            key={which}
            cx={spot.x}
            cy={spot.y}
            r="11"
            className="ade-quiet-handle"
            tabIndex={locked ? -1 : 0}
            role="slider"
            aria-label={which === "start" ? "Quiet starts" : "Quiet ends"}
            aria-disabled={locked}
            aria-valuemin={0}
            aria-valuemax={DAY - 1}
            aria-valuenow={minute}
            aria-valuetext={clockWords(minute)}
            onKeyDown={key(which)}
            onPointerDown={(event) => {
              if (locked) return;
              svg.current?.setPointerCapture(event.pointerId);
              setDrag({ which, start, end });
            }}
          />
        );
      })}
    </svg>
  );
}
