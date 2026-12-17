const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === "object" && !Array.isArray(value));

export type CliDragPoint = { x: number; y: number; local?: boolean };

/** Parses a single `x,y` coordinate pair (accepting optional whitespace around the comma). */
export function parseCoordinatePair(raw: string | null | undefined): { x: number; y: number } | null {
  if (!raw) return null;
  const match = raw.trim().match(/^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/);
  if (!match) return null;
  const x = Number(match[1]);
  const y = Number(match[2]);
  return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
}

/**
 * Parses `--path "x1,y1;x2,y2;..."` (semicolon, pipe, or whitespace separated)
 * or a JSON array of `{ x, y }` objects (bounded to 2–128 points).
 */
export function parseDragPath(
  raw: string,
  commandLabel: string,
  usageError: (message: string) => Error,
): CliDragPoint[] {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw usageError(`${commandLabel} --path requires at least 2 points (e.g. "10,20;50,60;90,20").`);
  }
  let points: CliDragPoint[];
  if (trimmed.startsWith("[")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (error) {
      throw usageError(`${commandLabel} --path invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!Array.isArray(parsed)) {
      throw usageError(`${commandLabel} --path JSON must be an array of { x, y } objects.`);
    }
    points = parsed.map((entry, idx) => {
      if (!isRecord(entry) || typeof entry.x !== "number" || !Number.isFinite(entry.x) || typeof entry.y !== "number" || !Number.isFinite(entry.y)) {
        throw usageError(`${commandLabel} --path[${idx}] requires numeric x and y.`);
      }
      return {
        x: entry.x,
        y: entry.y,
        ...(typeof entry.local === "boolean" ? { local: entry.local } : {}),
      };
    });
  } else {
    const segments = /[;|]/.test(trimmed)
      ? trimmed.split(/[;|]/).map((s) => s.trim()).filter(Boolean)
      : trimmed.split(/\s+/).filter(Boolean);
    points = segments.map((segment, idx) => {
      const pt = parseCoordinatePair(segment);
      if (!pt) {
        throw usageError(`${commandLabel} --path point #${idx + 1} ('${segment}') must be in x,y format.`);
      }
      return pt;
    });
  }
  if (points.length < 2 || points.length > 128) {
    throw usageError(`${commandLabel} --path requires between 2 and 128 points.`);
  }
  return points;
}
