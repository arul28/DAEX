import type { RemoteRuntimeUpdateBlock } from "./types/remoteRuntime";
import type { UpdateBlockHolder } from "./types/sync";

/**
 * `kind` of an `update-blocked.json` this app writes when an update another
 * computer asked for stops after its answer went back (agents started, a
 * download failed, the install did not start). The Windows installer's report
 * has no `kind`: it lists the processes that held the install folder.
 */
export const UPDATE_BLOCK_REFUSED_KIND = "refused";

/** At most this many characters of a refusal's reason travel to other devices. */
export const MAX_UPDATE_BLOCK_MESSAGE_CHARS = 400;

/**
 * A refusal's reason, from the file or off the wire, as one sentence (it ends
 * in a stop); null when absent or blank.
 */
export function readUpdateBlockMessage(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const message = raw.replace(/\s+/g, " ").trim().slice(0, MAX_UPDATE_BLOCK_MESSAGE_CHARS - 1);
  if (!message) return null;
  return /[.!?]$/.test(message) ? message : `${message}.`;
}

/**
 * For an attempt saved without its send time (`sentAtMs`): its time is the
 * answer's, so a refusal written while the answer travelled back sits a little
 * before it. The phone uses the same value (`MachineUpdateStore.swift`).
 */
export const UPDATE_REFUSAL_CLOCK_SLACK_MS = 2_000;

/**
 * Whether a machine's report says it stopped this update attempt: a refusal
 * (it has a `message`), written at or after `sinceMs`, for its version.
 *
 * `sinceMs` is when the request left this computer. A refusal's time is rebuilt
 * on the reader's clock from an age, which adds the reply's trip and never
 * removes it, so a refusal of this request always reads at or after its send.
 * A refusal of the try before it (still in the brain's cache for a few
 * seconds) reads before it and never ends this one.
 */
export function updateRefusalMatches(
  block: { at: number; targetVersion: string | null; message?: string } | null | undefined,
  attempt: { sinceMs: number; targetVersion: string | null },
): block is { at: number; targetVersion: string | null; message: string } {
  if (!block?.message) return false;
  if (block.at < attempt.sinceMs) return false;
  return !block.targetVersion || !attempt.targetVersion || block.targetVersion === attempt.targetVersion;
}

/**
 * A machine's `lastUpdateBlock` off the wire (`SyncHostUpdateBlock`: an age,
 * not a time), on this computer's clock at `nowMs`; null when absent or
 * malformed. Desktop reads it from `runtimeInfo`, the web client from the
 * brain's hello and `brain_status` (the phone: `HostUpdateFacts.fromHello`).
 */
export function updateBlockFromWire(value: unknown, nowMs: number): RemoteRuntimeUpdateBlock | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const ageMs = typeof record.ageMs === "number" && Number.isFinite(record.ageMs) && record.ageMs >= 0 ? record.ageMs : null;
  if (ageMs == null) return null;
  const message = readUpdateBlockMessage(record.message);
  return {
    at: nowMs - ageMs,
    targetVersion: typeof record.targetVersion === "string" && record.targetVersion.trim() ? record.targetVersion.trim() : null,
    holders: readUpdateBlockHolders(record.holders),
    ...(message ? { message } : {}),
  };
}

/** The same report, read twice: `at` is rebuilt from an age each read, so it moves a little. */
export function sameUpdateBlock(a: RemoteRuntimeUpdateBlock | null, b: RemoteRuntimeUpdateBlock | null): boolean {
  if (!a || !b) return a === b;
  return a.targetVersion === b.targetVersion
    && (a.message ?? null) === (b.message ?? null)
    && a.holders.length === b.holders.length
    && Math.abs(a.at - b.at) < 2_000;
}

/** Whether a refusal's reason already tells the person to try again. */
export function updateRefusalSaysRetry(message: string): boolean {
  return /\b(retry|try again)\b/i.test(message);
}

/** At most this many processes ride with a blocked update (the installer lists 8). */
export const MAX_UPDATE_BLOCK_HOLDERS = 8;

/**
 * The processes in a blocked-update report, from the installer's file or off
 * the wire: each needs a whole pid and a name; anything else is dropped.
 */
export function readUpdateBlockHolders(raw: unknown): UpdateBlockHolder[] {
  if (!Array.isArray(raw)) return [];
  const holders: UpdateBlockHolder[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    const pid = typeof record.pid === "number" && Number.isInteger(record.pid) ? record.pid : null;
    const name = typeof record.name === "string" ? record.name.trim() : "";
    if (pid == null || !name) continue;
    const holderPath = typeof record.path === "string" && record.path.trim() ? record.path.trim() : null;
    holders.push({ pid, name, path: holderPath });
    if (holders.length === MAX_UPDATE_BLOCK_HOLDERS) break;
  }
  return holders;
}

/**
 * What kept a failed update from installing, as a closed answer for analytics
 * (`ade_update_install_did_not_land.blocked_by`): no report for that version,
 * a program from outside the install folder holding its files (the usual
 * cause: a dev copy of ADE, an editor, a shell), only ADE's own programs, or a
 * report that named nothing.
 */
export const UPDATE_BLOCK_CAUSES = ["none", "outside_process", "ade_process", "unknown"] as const;
export type UpdateBlockCause = (typeof UPDATE_BLOCK_CAUSES)[number];

/**
 * `raw` is the installer's parsed `update-blocked.json`; `targetVersion` the
 * update that did not land, asked for at `requestedAtMs` (same machine, same
 * clock). A report from before that request belongs to an earlier try; with no
 * known request time, none counts.
 */
export function updateBlockCause(raw: unknown, targetVersion: string, requestedAtMs: number): UpdateBlockCause {
  if (!raw || typeof raw !== "object" || !Number.isFinite(requestedAtMs)) return "none";
  const record = raw as Record<string, unknown>;
  // A refusal never ran the installer: nothing held its files.
  if (record.kind === UPDATE_BLOCK_REFUSED_KIND) return "none";
  const reported = typeof record.targetVersion === "string" ? record.targetVersion.trim() : "";
  if (!reported || reported !== targetVersion.trim()) return "none";
  const at = typeof record.at === "string" ? Date.parse(record.at) : Number.NaN;
  if (!Number.isFinite(at) || at < requestedAtMs) return "none";
  const holders = readUpdateBlockHolders(record.holders);
  if (holders.length === 0) return "unknown";
  const installDir = typeof record.installDir === "string" ? normalizeWindowsDir(record.installDir) : "";
  const inside = (holderPath: string | null) =>
    Boolean(installDir && holderPath && normalizeWindowsDir(holderPath).startsWith(installDir));
  return holders.some((holder) => !inside(holder.path)) ? "outside_process" : "ade_process";
}

function normalizeWindowsDir(value: string): string {
  return `${value.trim().replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase()}\\`;
}
