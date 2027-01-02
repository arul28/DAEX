import type { CloudAgentMaker } from "../../../shared/adeCloud";
import type { CloudLaunchRecord } from "../../../../../account-directory/src/cloud/contract";
import type { ChatLaunchCloudRefusal, ChatLaunchCloudState } from "../../../shared/types";
import { githubRepoOf } from "../../../shared/cloudLaneLaunch";
import type { CloudGitPreflight } from "../../../shared/cloudGitCredential";
import { requireNormalizedUuid } from "../../../shared/uuid";
import type {
  ChatLaunchArgs,
  ChatLaunchEvent,
  ChatLaunchStage,
  ChatLaunchStageId,
  OpenProjectBinding,
  RemoteRuntimeProjectRecord,
} from "../../../shared/types";
import { getErrorMessage } from "../shared/utils";
import type { CloudMachineCreatorDeps } from "./cloudMachineCreator";
import { CloudProviderError } from "./cloudProvider";
import { BRAND } from "../../../shared/brand";

/**
 * The pure parts of an ADE Cloud lane launch (`cloudLaneLaunchService.ts`):
 * its dependencies' shape, its timings and sentences, and the helpers that
 * read a launch's args or an error without touching anything.
 */

export type Logger = {
  info: (event: string, meta?: Record<string, unknown>) => void;
  warn: (event: string, meta?: Record<string, unknown>) => void;
  error?: (event: string, meta?: Record<string, unknown>) => void;
};

export type RemoteBinding = OpenProjectBinding & { kind: "remote" };

export type CloudLaneLaunchDeps = {
  /** The folder that holds one record per launch (in the app's data folder). */
  recordsDir: string;
  logger: Logger;
  /** Every snapshot change, as a renderer's `chatLaunch.onEvent` expects it. */
  emit: (event: ChatLaunchEvent) => void;
  /**
   * The provider (deletes, metadata), the account (its token, the account
   * machines list), the account service's address for the server launcher,
   * and (on desktop) the hidden ticket approval window used only if a server
   * launch falls back to `needs_approval`.
   */
  creator: Omit<CloudMachineCreatorDeps, "pendingCreates">;
  /** This machine's update track: the launch's computer follows the same one. */
  updateChannel?: () => "stable" | "beta" | null;
  removeAccountMachine: (machineKey: string) => Promise<unknown>;
  /**
   * A cancel deleted the launch's computer: forget this app's saved
   * connection to it, as Delete computer does. Unset where no connections
   * are saved (a brain).
   */
  forgetMachineConnections?: (machine: { machineKey: string | null; instanceId: string }) => void;
  /**
   * Streams one file from this computer to the project on the new computer;
   * the path there (a message queued while the lane is set up). Unset (a
   * brain host): files from here are refused.
   */
  uploadAttachment?: (binding: RemoteBinding, input: { sourcePath: string; filename: string }) => Promise<{ path: string }>;
  /** Pairs this app with an account machine; this app's remote target id for it. */
  pairMachine: (machineKey: string) => Promise<{ targetId: string }>;
  /** Connects to a saved remote target (waking a sleeping cloud computer). Truthy once connected. */
  connect: (targetId: string, options?: { background?: boolean }) => Promise<unknown>;
  /** The projects on a connected computer: the launch's shows up once the computer cloned it. */
  listProjects: (targetId: string) => Promise<RemoteRuntimeProjectRecord[]>;
  /**
   * Contract C4, at the start, before anything is made: can a new cloud
   * computer clone this repository (`cloudGitPreflight` in
   * `cloudGitCredential.ts`)? A refusal ends the start with its words.
   * Unset: no check.
   */
  gitPreflight?: (originUrl: string) => Promise<CloudGitPreflight>;
  resolveBinding: (targetId: string, projectId: string, rootPath: string) => Promise<RemoteBinding>;
  /** One `chat` action on the computer's brain, through its pin. */
  callChatAction: (binding: RemoteBinding, action: string, args: Record<string, unknown>) => Promise<unknown>;
  /** The brain's `chat_launch_event`s while subscribed. `onEnded` fires when the stream stops by itself. */
  subscribeChatLaunchEvents: (
    binding: RemoteBinding,
    onEvent: (event: ChatLaunchEvent) => void,
    onEnded: () => void,
  ) => Promise<() => void>;
  /**
   * A launch made a new cloud computer. A brain passes it on to the sign-in
   * renewal (`providerLoginCloudComputers.ts`), as its maker does. Unset in
   * the app, where nothing listens.
   */
  onComputerCreated?: () => void;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  /** How long after creation the service resumes launches a quit left behind. */
  resumeDelayMs?: number;
  /** How long a finished launch stays readable here. */
  finishedRetentionMs?: number;
};

export type CloudLaneLaunchStartInput = {
  args: ChatLaunchArgs;
  /** The git origin of the project the person pressed Send in. */
  originUrl: string | null;
  /** An agent's chat that started it: written on the computer, so that chat may delete it. */
  madeByChat?: string | null;
  /** The kind of agent that started it, also with no chat (an automation, ADE MCP); null for a person. */
  madeByAgent?: CloudAgentMaker | null;
  /** The account the start was approved for (`CloudLaneLaunchRecord.accountId`). */
  accountId?: string | null;
  /** This computer's copies of the launch's files from another machine (`CloudLaneLaunchRecord.localCopies`). */
  localCopies?: Record<string, string>;
  /** Synchronous pre-start check: true when a subagent's parent chat was deleted during async preflight so the pipeline never starts. */
  isOrphaned?: () => boolean;
};

export const CANCEL_PIPELINE_WAIT_MS = 15_000;
export const DEFAULT_RESUME_DELAY_MS = 15_000;
/** A cancel that found no computer yet keeps looking this long in case ADE Cloud still makes it. */
export const CANCELLED_CREATE_FOLLOW_MS = 10 * 60_000;
export const CANCELLED_CREATE_FOLLOW_POLL_MS = 15_000;
export const CONNECT_RETRY_MS = 3_000;
/** After the hand-off, how often a dropped event stream is followed again, and how many times. */
export const RESUBSCRIBE_MS = 15_000;
export const RESUBSCRIBE_ATTEMPTS = 20;

export const CANT_MAKE_COMPUTER = `${BRAND.CLOUD_NAME} can't make a computer right now. Try again soon.`;
/** Where this launch can't send files to the new computer (a brain host has no upload route to it). */
export const CANT_CARRY_FILES = `Files from this computer can't go to a new ${BRAND.CLOUD_NAME} computer from here. Start without them, then add them once it runs.`;

/** A cancelled launch's computer that is still there, named so a person can find and delete it. */
export const cantDeleteComputer = (name: string): string =>
  `${BRAND.NAME} couldn't delete the computer "${name}" it made. It tries again for a few minutes and when ${BRAND.NAME} next opens, or delete it in Settings › ${BRAND.CLOUD_NAME}.`;
/** The computer said that it did not take the message. */
export class MessageNotTaken extends Error {}
/** The computer's brain answers so for a launch that it keeps no more (`chatLaunchService.ts`). */
export const isLaunchNotFound = (error: unknown): boolean => /Launch not found/i.test(getErrorMessage(error));
export class LaunchCancelled extends Error {
  constructor() { super("Launch cancelled."); }
}

/**
 * The server says the launch is cancelled (from the web, the phone, the CLI
 * or another desktop): the card shows a cancel, never a failure with a Retry.
 * `endNote`: what the sign-in wait cost, when it ended there.
 */
export class LaunchCancelledOnServer extends Error {
  /** `keptComputerId`: someone used the computer and the cancel kept it, so nothing here may delete it. */
  constructor(readonly endNote: string | null, readonly keptComputerId: string | null = null) { super("Launch cancelled on the server."); }
}

/** The launch ended with its computer, and the server says how; null: the server has no such launch any more. */
export class LaunchEndedOnServer extends Error {
  constructor(readonly server: CloudLaunchRecord | null) { super("The launch ended on the server."); }
}

/**
 * A failure whose message is already the plain sentence to show. `refusal`:
 * the server's refusal code when the card offers a way out of its own (the
 * computer limit card).
 */
export class LaunchStepError extends Error {
  /**
   * `onSignIn`: the launch ended in its provider sign-in step, which has no
   * row of its own on the card, so no row is marked failed (the first row not
   * done would be the brain's "Fetch base branch", which never ran).
   */
  constructor(
    message: string,
    readonly refusal: ChatLaunchCloudRefusal | null = null,
    readonly onSignIn = false,
    /** The GitHub page that fixes a refused start (`ChatLaunchCloudState.fix`). */
    readonly fix: ChatLaunchCloudState["fix"] = null,
  ) {
    super(message);
  }
}

export const requireLaunchId = (value: unknown): string => requireNormalizedUuid(value, "launchId must be a UUID.");

export function clip(text: string, max = 240): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** `https://github.com/owner/repo.git` for a GitHub origin, else null: only GitHub repositories are cloned on another computer. */
export function githubClone(originUrl: string | null): { identity: string; cloneUrl: string; repoName: string } | null {
  const repo = githubRepoOf(originUrl);
  if (!repo) return null;
  // The identity is lowercased; the folder keeps the repository's own spelling.
  const spelled = /([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(String(originUrl).trim().replace(/[?#].*$/, ""))?.[1];
  const repoName = spelled && spelled.toLowerCase() === repo.repo.toLowerCase() ? spelled : repo.repo;
  return { identity: repo.identity, cloneUrl: `https://github.com/${repo.owner}/${repo.repo}.git`, repoName };
}

/** A file on this computer: it goes to the new computer at the hand-off. Links need nothing. */
export function hasLocalAttachments(attachments: ChatLaunchArgs["attachments"]): boolean {
  return (attachments ?? []).some((attachment) => attachment.type !== "image-url");
}

/**
 * The one plain sentence for a failed stage. ADE's own cloud steps and the
 * server already say what happened in plain words; raw git or connection
 * errors are mapped, and the raw text stays in the log.
 */
export function cloudLaneLaunchFailureSentence(stage: ChatLaunchStageId, error: unknown): string {
  if (error instanceof LaunchStepError) return error.message;
  const raw = getErrorMessage(error);
  if (/no space left on device|ENOSPC|disk is full/i.test(raw)) {
    return "The computer's disk is full. Pick a bigger size or free up space on it, then retry.";
  }
  if (stage === "computer" || stage === "join") {
    return clip(raw) || (stage === "computer" ? CANT_MAKE_COMPUTER : "The new computer couldn't join your account.");
  }
  if (stage === "clone") {
    if (/repository not found|authentication failed|could not read username|permission denied|access denied|returned error: 40[34]/i.test(raw)) {
      return `The new computer can't read this repository. Check that ${BRAND.CLOUD_NAME} can sign in to GitHub for it, then retry.`;
    }
    if (error instanceof CloudProviderError) return clip(raw);
    return `${BRAND.NAME} couldn't clone the repository on the new computer.`;
  }
  return `${BRAND.NAME} couldn't start setting up the lane on the new computer.`;
}
