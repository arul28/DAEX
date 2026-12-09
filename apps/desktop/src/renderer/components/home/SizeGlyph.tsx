import type { Span } from "./homeGridPack";

/**
 * A widget size as a tiny cell diagram: the filled cells of a 2×2 block.
 * The Home widget picker and the project page's size menu both use it.
 */
export function SizeGlyph({ span }: { span: Span }) {
  return (
    <svg viewBox="0 0 22 22" width="22" height="22" aria-hidden className="kit-size-glyph">
      {[0, 1].map((row) => [0, 1].map((col) => (
        <rect
          key={`${row}-${col}`}
          x={1 + col * 11}
          y={1 + row * 11}
          width="9"
          height="9"
          rx="2"
          data-on={col < span.w && row < span.h ? "true" : undefined}
        />
      )))}
    </svg>
  );
}
