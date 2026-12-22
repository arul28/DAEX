import path from "node:path";
import { BRAND } from "../../../shared/brand";
import { parseCodeHostRemote } from "../../../shared/codeHost";
import {
  PROJECT_PUBLISH_METADATA_KEY,
  PROJECT_PUBLISH_QUESTION_IDS,
  PROJECT_PUBLISH_REASON_MAX_CHARS,
  type PublishToGithubRequestCard,
  type PublishToGithubRequestResult,
  type PublishToGithubSizeWarning,
} from "../../../shared/publishToGithubRequest";
import type { PublishProjectInput, PublishProjectResult } from "../../../shared/types/core";
import {
  cardTimeoutMs,
  firstAnswer,
  joinInFlight,
  readCardArgs,
  type CardRequestChatInput,
} from "../chat/chatCardRequest";

/**
 * `project_publish.request` -- show an in-chat Publish to GitHub card when a
 * project is DAEX-hosted or local-only and the user asks to publish (or repo
 * size approaches limits).
 *
 * Modeled directly on `integrationConnectRequest.ts`: deduplicated in-flight
 * per chat session, runs `publishCurrentProject` inside `beforeAccept` so
 * failures stay visible on the card, and supplies fallback `ask_user` questions
 * for older desktop/mobile clients.
 */

export type PublishToGithubRequestDeps = {
  projectRoot: string;
  requestChatInput: CardRequestChatInput;
  readOriginUrl: () => Promise<string | null> | string | null;
  readGithubConnectionStatus: () => Promise<{ connected: boolean; userLogin: string | null }>;
  publishCurrentProject: (args: PublishProjectInput) => Promise<PublishProjectResult>;
};

const inFlight = new Map<string, Promise<PublishToGithubRequestResult>>();

function parseSizeWarning(raw: unknown): PublishToGithubSizeWarning | undefined {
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

export async function requestPublishToGithub(
  deps: PublishToGithubRequestDeps,
  rawArgs: unknown,
): Promise<PublishToGithubRequestResult> {
  const args = readCardArgs(rawArgs);
  const chatSessionId = typeof args.chatSessionId === "string" ? args.chatSessionId.trim() : "";
  if (!chatSessionId) {
    throw new Error(`Publishing via card needs a chat to ask in. Run \`daex projects publish-github\` from inside a ${BRAND.NAME} chat.`);
  }
  return await joinInFlight(inFlight, chatSessionId, () => askToPublish(deps, args, chatSessionId));
}

async function askToPublish(
  deps: PublishToGithubRequestDeps,
  args: Record<string, unknown>,
  chatSessionId: string,
): Promise<PublishToGithubRequestResult> {
  const originUrl = (await Promise.resolve(deps.readOriginUrl()).catch(() => null))?.trim() || null;
  const parsed = parseCodeHostRemote(originUrl);
  if (parsed && (parsed.kind === "github" || parsed.kind === "github_enterprise")) {
    return { published: false, reason: "already_github" };
  }
  const currentStorageKind: "daex" | "local" = parsed?.kind === "daex" ? "daex" : "local";

  const reason = (typeof args.reason === "string" ? args.reason.trim() : "").slice(0, PROJECT_PUBLISH_REASON_MAX_CHARS);
  if (!reason) {
    throw new Error("Say why you want to publish this project to GitHub (--reason). The person decides from that one line.");
  }

  const ghStatus = await deps.readGithubConnectionStatus().catch(() => ({ connected: false, userLogin: null }));
  const suggestedName = (typeof args.name === "string" && args.name.trim())
    ? args.name.trim()
    : path.basename(deps.projectRoot) || "project";
  const suggestedOwner = (typeof args.owner === "string" && args.owner.trim())
    ? args.owner.trim()
    : ghStatus.userLogin;
  const defaultPrivate = args.isPrivate !== false && args.public !== true;
  const sizeWarning = parseSizeWarning(args.sizeWarning);
  const timeoutMs = cardTimeoutMs(args);

  const card: PublishToGithubRequestCard = {
    reason,
    suggestedName,
    suggestedOwner: suggestedOwner ?? null,
    defaultPrivate,
    githubConnected: ghStatus.connected,
    currentStorageKind,
    ...(sizeWarning ? { sizeWarning } : {}),
  };

  const questions = [
    {
      id: PROJECT_PUBLISH_QUESTION_IDS.owner,
      header: "GitHub owner",
      question: "GitHub user or organization (leave blank for your personal account)",
      allowsFreeform: true,
    },
    {
      id: PROJECT_PUBLISH_QUESTION_IDS.name,
      header: "Repository name",
      question: `Repository name on GitHub (suggestion: ${suggestedName})`,
      allowsFreeform: true,
    },
    {
      id: PROJECT_PUBLISH_QUESTION_IDS.visibility,
      header: "Visibility",
      question: "Should the new GitHub repository be private or public?",
      allowsFreeform: false,
      options: [
        { label: "Private", value: "private", description: "Only you and invited collaborators can see it.", recommended: defaultPrivate },
        { label: "Public", value: "public", description: "Anyone on GitHub can view it.", recommended: !defaultPrivate },
      ],
    },
    {
      id: PROJECT_PUBLISH_QUESTION_IDS.confirm,
      header: "Confirm publish",
      question: "Create the GitHub repository and push all branches and tags now?",
      allowsFreeform: false,
      options: [
        { label: "Publish to GitHub", value: "publish", description: "Creates the repository and switches origin.", recommended: true },
        { label: "Not now", value: "decline", description: "Keep the project as is for now." },
      ],
    },
  ];

  let publishedResult: PublishProjectResult | null = null;
  let resolvedPrivate = defaultPrivate;

  const beforeAccept = async (answers: Record<string, string[]>): Promise<void> => {
    const confirmAnswer = firstAnswer(answers, PROJECT_PUBLISH_QUESTION_IDS.confirm);
    if (confirmAnswer === "decline") return;
    if (confirmAnswer !== "publish") throw new Error("Confirm publishing to GitHub first.");

    const ownerAnswer = firstAnswer(answers, PROJECT_PUBLISH_QUESTION_IDS.owner).trim() || ghStatus.userLogin;
    const nameAnswer = firstAnswer(answers, PROJECT_PUBLISH_QUESTION_IDS.name).trim();
    const visAnswer = firstAnswer(answers, PROJECT_PUBLISH_QUESTION_IDS.visibility).trim();
    if (!ownerAnswer || !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(ownerAnswer)) throw new Error("Choose a GitHub owner.");
    if (!/^[A-Za-z0-9_.-]{1,100}$/.test(nameAnswer) || /^\.{1,2}$/.test(nameAnswer)) throw new Error("Choose a repository name.");
    if (visAnswer !== "private" && visAnswer !== "public") throw new Error("Choose the repository visibility.");
    resolvedPrivate = visAnswer === "private";

    publishedResult = await deps.publishCurrentProject({
      owner: ownerAnswer,
      name: nameAnswer,
      isPrivate: resolvedPrivate,
    });
  };

  const response = await deps.requestChatInput({
    beforeAccept,
    chatSessionId,
    title: "Publish to GitHub",
    body: reason,
    timeoutMs,
    allowsFreeform: false,
    eventDescription: "Publish project to GitHub",
    providerMetadata: { [PROJECT_PUBLISH_METADATA_KEY]: card },
    questions,
  });

  if (publishedResult) {
    const res = publishedResult as PublishProjectResult;
    return {
      published: true,
      ...("recoveryNote" in res ? { recoveryNote: res.recoveryNote } : {}),
      fullName: res.fullName,
      htmlUrl: res.htmlUrl,
      owner: res.owner,
      name: res.name,
      isPrivate: res.isPrivate ?? resolvedPrivate,
    };
  }
  if (response.timedOut) {
    return { published: false, reason: "timed_out" };
  }
  return { published: false, reason: "declined" };
}
