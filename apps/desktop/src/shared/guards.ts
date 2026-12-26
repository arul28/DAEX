/**
 * The checks for an unknown value that many modules need. Dependency-free, so
 * any module can use them without an import cycle.
 */

/** An object with fields: not null and not an array. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A plain object's fields, or null for anything else (arrays included). */
export function readRecord(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}
