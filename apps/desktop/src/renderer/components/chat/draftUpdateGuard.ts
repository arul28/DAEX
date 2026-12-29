import type {
  DraftEntry,
  DraftScheduleInput,
  DraftSendNowArgs,
  DraftStatus,
  DraftUpdateArgs,
} from "../../../shared/types";
import { isUnsupportedRemoteCommandError } from "../../webclient/adapter/infra/commandCaller";

export type DraftVersionGuard = {
  expectedUpdatedAt?: string;
  expectedStatus: DraftStatus;
};

/**
 * Snapshot the version & status of a draft when an editor or schedule form
 * opens so later writes can prove the row has not moved on since.
 */
export function draftVersionGuard(
  entry: Pick<DraftEntry, "createdAt" | "updatedAt" | "kind" | "status">,
): DraftVersionGuard {
  const expectedUpdatedAt = entry.updatedAt?.trim() || entry.createdAt?.trim() || undefined;
  const expectedStatus: DraftStatus = entry.status
    ?? (entry.kind === "scheduled" ? "scheduled" : "draft");
  return {
    ...(expectedUpdatedAt ? { expectedUpdatedAt } : {}),
    expectedStatus,
  };
}

/** Strip Electron IPC remote-method wrapper prefixes from draft mutation errors. */
export function formatDraftActionError(error: unknown, fallback: string): string {
  const raw = error instanceof Error ? error.message.trim() : "";
  if (!raw) return fallback;
  return raw
    .replace(/^Error invoking remote method '[^']+':\s*/i, "")
    .replace(/^Error:\s*/i, "")
    .trim() || fallback;
}

/**
 * Compare a freshly-read row against the version captured when a reschedule
 * form opened. Used as a targeted pre-submit check for older hosts that do not
 * yet enforce `expectedUpdatedAt` / `expectedStatus` on `chat.updateDraft`.
 */
export function draftRescheduleConflictMessage(
  latest: Pick<DraftEntry, "createdAt" | "updatedAt" | "kind" | "status">,
  expected: DraftVersionGuard,
): string | null {
  const latestGuard = draftVersionGuard(latest);
  if (latestGuard.expectedStatus === "sending") {
    return "This draft is currently being sent and cannot be changed right now.";
  }
  if (latestGuard.expectedStatus !== expected.expectedStatus) {
    if (latestGuard.expectedStatus === "sent") {
      return "This draft was already sent. Refresh drafts before scheduling it again.";
    }
    return `This draft changed while you were editing it (status is now ${latestGuard.expectedStatus}). Refresh drafts and try again.`;
  }
  if (
    expected.expectedUpdatedAt
    && latestGuard.expectedUpdatedAt
    && latestGuard.expectedUpdatedAt !== expected.expectedUpdatedAt
  ) {
    if (latestGuard.expectedStatus === "sent") {
      return "This draft was already sent. Refresh drafts before scheduling it again.";
    }
    return "This draft was updated elsewhere while you were editing it. Refresh drafts and try again.";
  }
  return null;
}

export type RescheduleDraftResult =
  | { status: "updated"; entry: DraftEntry }
  | { status: "superseded" };

/**
 * Reschedule an existing draft with optimistic version guards plus a targeted
 * pre-submit freshness check so stale forms cannot silently re-arm delivered
 * drafts or corrupt in-flight sends even when connected to an older host.
 */
export async function rescheduleDraftWithGuards(args: {
  entryId: string;
  expected: DraftVersionGuard;
  schedule: DraftScheduleInput;
  listDrafts?: (() => Promise<DraftEntry[]>) | null;
  updateDraft: (payload: DraftUpdateArgs) => Promise<DraftEntry | null>;
  isStillAuthorized?: () => boolean;
}): Promise<RescheduleDraftResult> {
  const authorized = () => args.isStillAuthorized?.() ?? true;
  if (!authorized()) return { status: "superseded" };

  if (args.listDrafts) {
    let listed: DraftEntry[] | null = null;
    try {
      const result = await args.listDrafts();
      if (Array.isArray(result)) listed = result;
    } catch (listError) {
      if (!authorized()) return { status: "superseded" };
      if (!isUnsupportedRemoteCommandError(listError)) {
        throw listError;
      }
    }
    if (!authorized()) return { status: "superseded" };
    if (listed) {
      const latest = listed.find((candidate) => candidate.id === args.entryId);
      if (latest) {
        const conflict = draftRescheduleConflictMessage(latest, args.expected);
        if (conflict) throw new Error(conflict);
      }
    }
  }

  if (!authorized()) return { status: "superseded" };
  const updated = await args.updateDraft({
    id: args.entryId,
    schedule: args.schedule,
    ...args.expected,
  });
  if (!updated) throw new Error("That draft was taken on another machine.");
  return { status: "updated", entry: updated };
}

/**
 * Compare a freshly-read row against the version captured when the draft panel
 * was opened before issuing "Send now". Protects legacy hosts that do not yet
 * enforce `expectedUpdatedAt` / `expectedStatus` on `chat.sendDraftNow`.
 */
export function draftSendNowConflictMessage(
  latest: Pick<DraftEntry, "createdAt" | "updatedAt" | "kind" | "status">,
  expected: DraftVersionGuard,
): string | null {
  const latestGuard = draftVersionGuard(latest);
  if (latestGuard.expectedStatus === "sending") {
    return "This send is already going out.";
  }
  if (latestGuard.expectedStatus === "sent" && expected.expectedStatus !== "sent") {
    return "This draft was already sent.";
  }
  if (latestGuard.expectedStatus !== expected.expectedStatus) {
    return `This draft changed while you were viewing it (status is now ${latestGuard.expectedStatus}). Refresh drafts and try again.`;
  }
  if (
    expected.expectedUpdatedAt
    && latestGuard.expectedUpdatedAt
    && latestGuard.expectedUpdatedAt !== expected.expectedUpdatedAt
  ) {
    return latestGuard.expectedStatus === "sent"
      ? "This draft was already sent."
      : "This draft was updated elsewhere while you were viewing it. Refresh drafts and try again.";
  }
  return null;
}

export type SendDraftNowResult =
  | { status: "sent" }
  | { status: "superseded" };

/**
 * Send a draft immediately with optimistic version guards plus a targeted
 * preflight check so stale panels cannot trigger duplicate sends on older hosts.
 */
export async function sendDraftNowWithGuards(args: {
  entryId: string;
  expected: DraftVersionGuard;
  listDrafts?: (() => Promise<DraftEntry[]>) | null;
  sendNow: (payload: DraftSendNowArgs) => Promise<{ ok: boolean; error?: string }>;
  isStillAuthorized?: () => boolean;
}): Promise<SendDraftNowResult> {
  const authorized = () => args.isStillAuthorized?.() ?? true;
  if (!authorized()) return { status: "superseded" };

  if (args.listDrafts) {
    let listed: DraftEntry[] | null = null;
    try {
      const result = await args.listDrafts();
      if (Array.isArray(result)) listed = result;
    } catch (listError) {
      if (!authorized()) return { status: "superseded" };
      if (!isUnsupportedRemoteCommandError(listError)) {
        throw listError;
      }
    }
    if (!authorized()) return { status: "superseded" };
    if (listed) {
      const latest = listed.find((candidate) => candidate.id === args.entryId);
      if (latest) {
        const conflict = draftSendNowConflictMessage(latest, args.expected);
        if (conflict) throw new Error(conflict);
      }
    }
  }

  if (!authorized()) return { status: "superseded" };
  const result = await args.sendNow({
    id: args.entryId,
    ...args.expected,
  });
  if (!result.ok) {
    throw new Error(result.error?.trim() || "Could not send this draft.");
  }
  return { status: "sent" };
}
