/**
 * The folder of Settings › Disk space: one sheet per line of the list below
 * it, in the line's color. Click a sheet to lift it and open its line. The
 * lines do the same from the keyboard, so the picture is hidden from it.
 */
export type SpaceSheet = { key: string; hue: string; label: string };

/** Each sheet's lean and height, from the back of the folder to the front. */
const SHEETS: ReadonlyArray<readonly [number, number]> = [[-6, 4], [5, 12], [-3, 20], [3, 28], [-1.5, 36], [0.5, 44]];

export function SpaceFolder({ sheets, selected, onSelect }: {
  sheets: readonly SpaceSheet[];
  selected: string | null;
  onSelect: (key: string) => void;
}) {
  return (
    <svg className="ade-sp-folder" viewBox="0 -14 200 186" aria-hidden>
      <rect className="ade-sp-back" x="16" y="26" width="166" height="128" rx="13" />
      {sheets.slice(0, SHEETS.length).map((sheet, index) => {
        const [lean, top] = SHEETS[index]!;
        return (
          <g key={sheet.key} className="ade-sp-sheet" data-selected={sheet.key === selected || undefined} onClick={() => onSelect(sheet.key)}>
            <title>{sheet.label}</title>
            <g transform={`rotate(${lean} 98 150)`}>
              <rect className="ade-sp-paper" x="34" y={top} width="128" height="106" rx="8" />
              <rect x="34" y={top} width="128" height="8" rx="4" style={{ fill: sheet.hue }} />
            </g>
          </g>
        );
      })}
      <path className="ade-sp-front" d="M13 66H78C91 66 94 86 109 86H184Q198 86 197 98L192 158Q191 170 178 170H20Q7 170 6 158L0 78Q0 66 13 66Z" />
    </svg>
  );
}
