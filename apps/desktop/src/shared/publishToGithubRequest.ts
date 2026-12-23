import type { PendingInputRequest } from "./types/chat";

/**
 * In-chat Publish to GitHub card contract (`project_publish.request` / `daex projects publish-github`).
 *
 * Rides the standard pending-input machinery (`requestChatInput` -> `respondToInput`),
 * modeled on `integrationConnect.ts`. Desktop/web renders a dedicated native card when
 * `PROJECT_PUBLISH_METADATA_KEY` is present; older clients fall back to the structured
 * questions carried in the same request.
 */

export const PROJECT_PUBLISH_METADATA_KEY = "daexProjectPublishCard" as const;

export const PROJECT_PUBLISH_REASON_MAX_CHARS = 500;

export const PROJECT_PUBLISH_QUESTION_IDS = {
  owner: "publish_github_owner",
  name: "publish_github_name",
  /** Only the native card sends it; there is no question for it in the fallback. */
  description: "publish_github_description",
  visibility: "publish_github_visibility",
  confirm: "publish_github_confirm",
} as const;

export type PublishToGithubSizeWarning = {
  percentUsed?: number;
  largeFile?: string;
};

export type PublishToGithubRequestCard = {
  reason: string;
  suggestedName: string;
  suggestedOwner: string | null;
  defaultPrivate: boolean;
  githubConnected: boolean;
  currentStorageKind: "daex" | "local";
  sizeWarning?: PublishToGithubSizeWarning;
};

export type PublishToGithubRequestInput = {
  reason: string;
  name?: string;
  owner?: string;
  isPrivate?: boolean;
  public?: boolean;
  sizeWarning?: PublishToGithubSizeWarning;
  chatSessionId?: string;
  timeoutMs?: number;
};

export function parseSizeWarning(raw: unknown): PublishToGithubSizeWarning | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const percentUsed = typeof obj.percentUsed === "number" && Number.isFinite(obj.percentUsed)
    ? obj.percentUsed
    : undefined;
  const largeFile = typeof obj.largeFile === "string" && obj.largeFile.trim()
    ? obj.largeFile.trim()
    : undefined;
  if (percentUsed === undefined && largeFile === undefined) return undefined;
  return {
    ...(percentUsed !== undefined ? { percentUsed } : {}),
    ...(largeFile !== undefined ? { largeFile } : {}),
  };
}

export type PublishToGithubRequestResult =
  | {
      published: true;
      recoveryNote?: string;
      fullName: string;
      htmlUrl: string;
      owner: string;
      name: string;
      isPrivate: boolean;
    }
  | {
      published: false;
      reason: "declined" | "timed_out" | "already_github";
    };

function readRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

/** Read the Publish-to-GitHub card payload from a pending input request, or null if absent/malformed. */
export function readPublishToGithubRequestCard(
  request: Pick<PendingInputRequest, "providerMetadata"> | null | undefined,
): PublishToGithubRequestCard | null {
  const record = readRecord(request?.providerMetadata?.[PROJECT_PUBLISH_METADATA_KEY]);
  if (!record) return null;
  const storage = record.currentStorageKind;
  if (storage !== "daex" && storage !== "local") return null;
  const suggestedName = typeof record.suggestedName === "string" ? record.suggestedName.trim() : "";
  if (!suggestedName) return null;
  const suggestedOwner = typeof record.suggestedOwner === "string" && record.suggestedOwner.trim()
    ? record.suggestedOwner.trim()
    : null;
  const sizeWarning = parseSizeWarning(record.sizeWarning);
  return {
    reason: typeof record.reason === "string" ? record.reason.trim() : "",
    suggestedName,
    suggestedOwner,
    defaultPrivate: record.defaultPrivate !== false,
    githubConnected: record.githubConnected === true,
    currentStorageKind: storage,
    ...(sizeWarning
      ? { sizeWarning }
      : {}),
  };
}

/** Build the `answers` map submitted when the user confirms the native Publish-to-GitHub card. */
export function publishToGithubAnswers(args: {
  owner?: string | null;
  name: string;
  description?: string | null;
  isPrivate: boolean;
}): Record<string, string> {
  const description = args.description?.trim();
  return {
    [PROJECT_PUBLISH_QUESTION_IDS.confirm]: "publish",
    [PROJECT_PUBLISH_QUESTION_IDS.owner]: args.owner?.trim() ?? "",
    [PROJECT_PUBLISH_QUESTION_IDS.name]: args.name.trim(),
    ...(description ? { [PROJECT_PUBLISH_QUESTION_IDS.description]: description } : {}),
    [PROJECT_PUBLISH_QUESTION_IDS.visibility]: args.isPrivate ? "private" : "public",
  };
}
