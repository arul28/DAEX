/**
 * Where a proof artifact's bytes came from, as the broker stamps it in
 * `metadata`, and the one quiet line each proof surface prints about it.
 *
 * Rows filed before these fields existed carry none of them. Missing means
 * unknown, and unknown prints nothing.
 */

import type { ComputerUseArtifactOwner } from "./types/computerUseArtifacts";

export type ComputerUseProofSource = "ade-recorder" | "ade-capture" | "attached";

/**
 * Metadata keys only the broker may write. An input's own metadata is filed
 * too, so without this list a caller could claim "ade-recorder" for a file it
 * copied from somewhere.
 */
export const PROOF_PROVENANCE_METADATA_KEYS = [
  "proofSource",
  "recordedFrom",
  "recordedTo",
  "contentSha256",
  "contentBytes",
  "mediaCreatedAt",
  "recordedBeforeRequest",
  "turnId",
] as const;

export const PROOF_DUPLICATE_CODE = "PROOF_DUPLICATE" as const;

export type ProofProvenance = {
  source: ComputerUseProofSource | null;
  recordedFrom: string | null;
  recordedTo: string | null;
  mediaCreatedAt: string | null;
  recordedBeforeRequest: boolean;
  /**
   * Still time the recorder left out of the video. The recorder writes it
   * into the input's own metadata; it only shortens the file, so a caller
   * claiming it gains nothing.
   */
  idleCutMs: number | null;
};

function isoOrNull(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  return Number.isFinite(Date.parse(value)) ? value : null;
}

export function readProofProvenance(metadata: unknown): ProofProvenance {
  const record = metadata && typeof metadata === "object" && !Array.isArray(metadata)
    ? metadata as Record<string, unknown>
    : {};
  const source = record.proofSource === "ade-recorder"
    || record.proofSource === "ade-capture"
    || record.proofSource === "attached"
    ? record.proofSource
    : null;
  return {
    source,
    recordedFrom: isoOrNull(record.recordedFrom),
    recordedTo: isoOrNull(record.recordedTo),
    mediaCreatedAt: isoOrNull(record.mediaCreatedAt),
    recordedBeforeRequest: record.recordedBeforeRequest === true,
    idleCutMs: typeof record.idleCutMs === "number" && Number.isFinite(record.idleCutMs) && record.idleCutMs > 0
      ? record.idleCutMs
      : null,
  };
}

/** "0:23" / "1:04:02". */
export function formatProofDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const seconds = String(total % 60).padStart(2, "0");
  const minutes = Math.floor(total / 60) % 60;
  const hours = Math.floor(total / 3600);
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}`
    : `${minutes}:${seconds}`;
}

/** "idle cut 1:52", or null when less than a second was cut. */
export function proofIdleCutLabel(idleCutMs: number | null | undefined): string | null {
  if (typeof idleCutMs !== "number" || !Number.isFinite(idleCutMs) || idleCutMs < 1000) return null;
  return `idle cut ${formatProofDuration(idleCutMs)}`;
}

/** "10:24 AM" in the viewer's locale and time zone. */
export function formatProofClock(iso: string, locale?: string): string {
  return new Date(iso).toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" });
}

/** "Recorded at 5:19 AM, before this request." Null unless flagged. */
export function proofRecordedBeforeRequestLine(provenance: ProofProvenance, locale?: string): string | null {
  if (!provenance.recordedBeforeRequest) return null;
  return provenance.mediaCreatedAt
    ? `Recorded at ${formatProofClock(provenance.mediaCreatedAt, locale)}, before this request.`
    : "Recorded before this request.";
}

/** Owner kinds some proof drawer lists by: lane, chat, automation run, PR and issue. */
const DRAWER_OWNER_KINDS: ReadonlySet<string> = new Set<ComputerUseArtifactOwner["kind"]>([
  "lane",
  "chat_session",
  "automation_run",
  "github_pr",
  "linear_issue",
]);

/** Whether a proof with these owners shows in any drawer. One with none is filed nowhere. */
export function hasDrawerOwner(owners: ReadonlyArray<{ kind: string | null | undefined }>): boolean {
  return owners.some((owner) => Boolean(owner.kind && DRAWER_OWNER_KINDS.has(owner.kind)));
}

/**
 * The default caption for App Control proof, a still or a recording: the
 * app's page title and the lane, like "Todo · fix-login". "App" stands in for
 * a missing title. Never the launch command: `npm start` says nothing about
 * what the proof shows.
 */
export function appControlProofCaption(
  appTitle: string | null | undefined,
  laneName: string | null | undefined,
): string {
  const app = appTitle?.replace(/\s+/g, " ").trim() || "App";
  const lane = laneName?.trim();
  return lane ? `${app} · ${lane}` : app;
}

/** The words `ade proof review --chat` uses for a chat with no proof yet; ADE MCP reads them to tell that apart from a missing chat. */
export const CHAT_HAS_NO_PROOF_YET = "has no video or picture to review yet";
