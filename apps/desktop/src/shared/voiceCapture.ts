/** Busy or loading is transient. A missing worker falls back to Done only. */
export type DictationPreview = { raw: string; cleaned: string } | { retry: boolean };

export const MAX_DICTATION_PREVIEW_SAMPLES = 16_000 * 30;

export type VoiceCapturePhase = "starting" | "recording" | "transcribing";

export type VoiceCaptureControlAction = "focus" | "finish" | "cancel";

/**
 * Minimal cross-window state for the single active voice-dictation capture on
 * this desktop. Carries no transcript, draft, audio, or target metadata so
 * other windows and the macOS menu bar never disclose dictated content.
 *
 * `startedAt` is epoch ms once recording is ready, or `0` until ready.
 */
export type VoiceCaptureState = {
  id: string;
  phase: VoiceCapturePhase;
  startedAt: number;
  silent: boolean;
};

export type VoiceCaptureControlMessage = {
  id: string;
  action: VoiceCaptureControlAction;
};

const MAX_CAPTURE_ID_LENGTH = 128;

export function isVoiceCapturePhase(value: unknown): value is VoiceCapturePhase {
  return value === "starting" || value === "recording" || value === "transcribing";
}

export function isVoiceCaptureControlAction(value: unknown): value is VoiceCaptureControlAction {
  return value === "focus" || value === "finish" || value === "cancel";
}

export function parseVoiceCaptureId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_CAPTURE_ID_LENGTH) return null;
  return trimmed;
}

/**
 * Strictly parses an untrusted IPC payload into an exact 4-field
 * `VoiceCaptureState`, dropping any extra properties so content can never leak
 * across windows or into the menu bar.
 */
export function parseVoiceCaptureState(value: unknown): VoiceCaptureState | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const id = parseVoiceCaptureId(record.id);
  if (!id) return null;
  if (!isVoiceCapturePhase(record.phase)) return null;
  if (typeof record.startedAt !== "number" || !Number.isFinite(record.startedAt) || record.startedAt < 0) {
    return null;
  }
  if (typeof record.silent !== "boolean") return null;
  return {
    id,
    phase: record.phase,
    startedAt: record.startedAt,
    silent: record.silent,
  };
}

export function parseVoiceCaptureControlMessage(value: unknown): VoiceCaptureControlMessage | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const id = parseVoiceCaptureId(record.id);
  if (!id) return null;
  if (!isVoiceCaptureControlAction(record.action)) return null;
  return { id, action: record.action };
}

export function voiceCaptureStatesEqual(
  a: VoiceCaptureState | null,
  b: VoiceCaptureState | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.id === b.id
    && a.phase === b.phase
    && a.startedAt === b.startedAt
    && a.silent === b.silent
  );
}

/** Formats elapsed capture duration as `m:ss`, returning `0:00` until `startedAt > 0`. */
export function formatVoiceCaptureTimer(startedAt: number, nowMs: number = Date.now()): string {
  if (!Number.isFinite(startedAt) || startedAt <= 0 || !Number.isFinite(nowMs)) {
    return "0:00";
  }
  const elapsedSeconds = Math.max(0, Math.floor((nowMs - startedAt) / 1_000));
  const minutes = Math.floor(elapsedSeconds / 60);
  const seconds = elapsedSeconds % 60;
  return `${minutes}:${seconds.toString().padStart(2, "0")}`;
}
