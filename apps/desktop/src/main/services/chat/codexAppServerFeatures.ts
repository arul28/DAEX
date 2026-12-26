export const CODEX_COMPACTION_STALL_MS = 180_000;
export const PINNED_CODEX_APP_SERVER_VERSION = "0.180.0";

export type CodexAppServerVersion = {
  major: number;
  minor: number;
  patch: number;
};

export function parseCodexServerVersion(userAgent: unknown): CodexAppServerVersion | null {
  if (typeof userAgent !== "string") return null;
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(userAgent);
  if (!match) return null;
  const [major, minor, patch] = match.slice(1).map(Number);
  if (![major, minor, patch].every(Number.isSafeInteger)) return null;
  return { major, minor, patch };
}

export function codexServerAtLeast(
  version: CodexAppServerVersion | null,
  minMinor: number,
): boolean {
  if (!version) return false;
  if (version.major > 0) return true;
  return version.minor >= minMinor;
}

/** `thread/fork` `beforeTurnId` + `excludeTurns` + paginated history (0.145). */
export function codexServerSupportsPaginatedHistory(version: CodexAppServerVersion | null): boolean {
  return codexServerAtLeast(version, 145);
}

/** `thread/fork` with `beforeTurnId`: a fork that leaves out a running turn (0.145). */
export function codexServerSupportsForkBeforeTurn(version: CodexAppServerVersion | null): boolean {
  return codexServerAtLeast(version, 145);
}

export function codexServerSupportsDeferGoalContinuation(version: CodexAppServerVersion | null): boolean {
  return codexServerAtLeast(version, 145);
}

/** Durable FIFO `thread/queue/*` (0.146+). */
export function codexServerSupportsThreadQueue(version: CodexAppServerVersion | null): boolean {
  return codexServerAtLeast(version, 146);
}

export function codexServerSupportsThreadSettings(version: CodexAppServerVersion | null): boolean {
  return codexServerAtLeast(version, 146);
}

export function codexServerSupportsThreadRevert(version: CodexAppServerVersion | null): boolean {
  return codexServerAtLeast(version, 148);
}

/**
 * `thread/rollback` was removed in 0.156 (openai/codex#44915); revert and fork
 * replace it. An unknown version may still have it, so the caller tries it and
 * turns a method-not-found answer into a clear error.
 */
export function codexServerSupportsThreadRollback(version: CodexAppServerVersion | null): boolean {
  return !codexServerAtLeast(version, 156);
}

export function codexServerSupportsBackgroundTerminals(version: CodexAppServerVersion | null): boolean {
  return codexServerAtLeast(version, 146);
}

export function codexServerSupportsUserShell(version: CodexAppServerVersion | null): boolean {
  return codexServerAtLeast(version, 146);
}

export function codexServerSupportsMemoryRpc(version: CodexAppServerVersion | null): boolean {
  return codexServerAtLeast(version, 146);
}

/**
 * `thread/goal/set` / `thread/goal/clear` `origin` (0.162+), which records
 * whether a person or the harness mutated the goal.
 *
 * The server documents a missing provenance as "supplies no user
 * authorization", so a goal the user typed must say so or codex will not treat
 * it as theirs. The field is omitted on anything older — an unknown version
 * included — which leaves those servers exactly as they behave today.
 */
export function codexServerSupportsGoalMutationOrigin(version: CodexAppServerVersion | null): boolean {
  return codexServerAtLeast(version, 162);
}

/**
 * Experimental `thread/sample` (0.164+): one model answer on a hidden,
 * ephemeral fork of an idle thread, reusing its context and prompt cache. The
 * source conversation is never changed. An unknown version never gets it.
 */
export function codexServerSupportsThreadSample(version: CodexAppServerVersion | null): boolean {
  return codexServerAtLeast(version, 164);
}

/**
 * `thread/sample` prompts over 4,000 bytes (0.172+, openai/codex#62378).
 * Older servers refuse them; an unknown version keeps the old cap.
 */
export function codexServerSupportsLongThreadSamplePrompt(version: CodexAppServerVersion | null): boolean {
  return codexServerAtLeast(version, 172);
}

/**
 * `account/voiceSettings/read` & `account/voiceSettings/write` (0.174+,
 * openai/codex#63810). That release removed `voice` from `thread/realtime/start`
 * and moved voice selection to ChatGPT account preferences.
 */
export function codexServerSupportsAccountVoiceSettings(version: CodexAppServerVersion | null): boolean {
  return codexServerAtLeast(version, 174);
}

/**
 * `localAudio` turn input blocks (0.177+, introduced alongside GPT-6.3 Astra).
 * Older servers (and unknown versions) get a path hint instead so a turn is
 * never rejected with an unknown input type.
 */
export function codexServerSupportsLocalAudio(version: CodexAppServerVersion | null): boolean {
  return codexServerAtLeast(version, 177);
}

/**
 * With no reviewer named, a thread on `on-request` in the workspace sandbox
 * starts with OpenAI's AI reviewer as the approver (0.180+, openai/codex#68884).
 */
export function codexServerDefaultsToAutoReview(version: CodexAppServerVersion | null): boolean {
  return codexServerAtLeast(version, 180);
}

export type { ContextCompactFailReason as CodexCompactionFailReason } from "../../../shared/contextCompaction";
