/**
 * DAEX Verify: the one contract of its server routes (`account-directory/src/cloud/verify.ts`),
 * its engine (`main/services/verify/`), its GitHub publisher (`webhook-relay/src/verifyGithub.ts`)
 * and every client. Types, defaults and the reader of untrusted input; no I/O, so a Worker,
 * the brain and a browser import the same file.
 */
import type { CloudSizeId, CloudTierId } from "../cloudTiers";
import { THINKING_LEVELS, type ModelConfig, type ThinkingLevel } from "../types/models";

/* ---- A repository's settings (one account owns them) ---- */

export const VERIFY_TRIGGER_PRESETS = ["every_pr", "ready_for_review", "manual_only"] as const;
export type VerifyTriggerPreset = (typeof VERIFY_TRIGGER_PRESETS)[number];
export const VERIFY_PROOF_POLICIES = ["proven_only", "proven_and_verified"] as const;
export type VerifyProofPolicy = (typeof VERIFY_PROOF_POLICIES)[number];
export const VERIFY_PROOF_MODES = ["auto", "always", "code_only"] as const;
export type VerifyProofMode = (typeof VERIFY_PROOF_MODES)[number];
/** User-facing metadata for the 3-way visual proof mode selector. */
export const VERIFY_PROOF_MODE_META: Readonly<Record<VerifyProofMode, { label: string; description: string; runsLonger: boolean }>> = {
  auto: {
    label: "Auto",
    description: "Let Verify decide when booting the app and attaching screenshots or video adds real proof. Runs a little longer when visual proof is attached.",
    runsLonger: true,
  },
  always: {
    label: "Always with visual proof",
    description: "Boot the app and attach live screenshot or video proof for UI changes. The machine and model will run a little longer.",
    runsLonger: true,
  },
  code_only: {
    label: "Code only (fastest)",
    description: "Skip booting the app and visual proof. Fastest option.",
    runsLonger: false,
  },
};
export const VERIFY_CHECK_RUN_MODES = ["advisory", "blocking"] as const;
export type VerifyCheckRunMode = (typeof VERIFY_CHECK_RUN_MODES)[number];
export const VERIFY_FORK_POLICIES = ["skip", "code_only_no_secrets", "maintainer_trigger"] as const;
export type VerifyForkPolicy = (typeof VERIFY_FORK_POLICIES)[number];
export const VERIFY_ENVIRONMENT_MODES = ["code_only", "code_and_ui"] as const;
export type VerifyEnvironmentMode = (typeof VERIFY_ENVIRONMENT_MODES)[number];
export const VERIFY_SNAPSHOT_REFRESH_POLICIES = ["piggyback_on_drift", "weekly", "manual"] as const;
export type VerifySnapshotRefreshPolicy = (typeof VERIFY_SNAPSHOT_REFRESH_POLICIES)[number];

export type VerifyFilters = {
  /** Head branches, as globs. Empty: every branch. */
  branches: string[];
  /** Base branches, as globs. Empty: every branch. */
  targetBranches: string[];
  ignoreDrafts: boolean;
  ignoreBots: boolean;
  /** A pull request needs one of these. Empty: no label needed. */
  labels: string[];
  /** GitHub logins. Empty: everyone. */
  authors: string[];
  pathInclude: string[];
  pathExclude: string[];
  forkPolicy: VerifyForkPolicy;
};

/** Where DAEX Cloud runs it: a Linux size (Small to X-Large), a full Linux VM, or a Mac. */
export type VerifyCloudShape =
  | { kind: "linux"; size: CloudSizeId }
  | { kind: "full_vm" }
  | { kind: "mac" };

export type VerifyMachineTarget =
  /** `machineKey` is the computer's account key. `cloudFallback` is used while that computer is off. */
  | { kind: "own_machine"; machineKey: string; cloudFallback?: VerifyCloudShape | null }
  | { kind: "cloud"; shape: VerifyCloudShape };

/** Pull requests that change these files run somewhere else, such as `apps/ios/**` on a Mac. The first match wins. */
export type VerifyPathMachine = { paths: string[]; target: VerifyMachineTarget };

export type VerifyComputeConfig = {
  target: VerifyMachineTarget;
  pathBasedMachines: VerifyPathMachine[];
  timeCapMinutes: number;
  maxConcurrentRuns: number;
  /** DAEX Cloud credits this repository may use in a calendar month (UTC). Null: no cap. */
  monthlyCreditCap: number | null;
};

/** How the app under test starts. Commands run in the checkout, in order. */
export type VerifyBootRecipe = {
  install: string[];
  start: string | null;
  /** Commands that prove the app works once it answers (the smoke tier). */
  smoke: string[];
  port: number | null;
};

export type VerifyEnvironmentConfig = {
  mode: VerifyEnvironmentMode;
  bootRecipe: VerifyBootRecipe | null;
  /** `VERIFY.md`: what an agent needs to know to run this project. */
  verifyMd: string | null;
  readyCheckUrl: string | null;
  /**
   * NAMES of project secrets the app needs. Read on the computer that runs it and given to the
   * app's process when it starts: never stored here, never in a snapshot, never for a fork.
   */
  verifySecretNames: string[];
  snapshotRefreshPolicy: VerifySnapshotRefreshPolicy;
};

/** Something Verify learned about this repository. The person can edit and delete it. */
export type VerifyMemoryRule = {
  id: string;
  text: string;
  createdAt: number;
  sourceRunId?: string;
  sourceFindingId?: string;
};

export type VerifyRepoConfig = {
  enabled: boolean;
  trigger: VerifyTriggerPreset;
  cancelStaleOnPush: boolean;
  incrementalDeltaOnPush: boolean;
  autoResolveFixedThreads: boolean;
  singleUpdatingSummary: boolean;
  commentOnCleanPr: boolean;
  proofPolicy: VerifyProofPolicy;
  proofMode: VerifyProofMode;
  checkRunMode: VerifyCheckRunMode;
  filters: VerifyFilters;
  /** Null: the computer's own default model. Any model the person can chat with, their AI plans included. */
  modelConfig: ModelConfig | null;
  computeConfig: VerifyComputeConfig;
  environmentConfig: VerifyEnvironmentConfig;
  customInstructions: string;
  memoryRules: VerifyMemoryRule[];
};

/** A change to saved settings. What is left out keeps its value. */
export type VerifyRepoConfigChange = Partial<Omit<VerifyRepoConfig, "filters" | "computeConfig" | "environmentConfig">> & {
  filters?: Partial<VerifyFilters>;
  computeConfig?: Partial<VerifyComputeConfig>;
  environmentConfig?: Partial<VerifyEnvironmentConfig>;
};

export const VERIFY_LIMITS = {
  timeCapMinutes: { min: 2, max: 60 },
  maxConcurrentRuns: { min: 1, max: 10 },
  monthlyCreditCap: { min: 1, max: 100_000 },
  customInstructions: 8_000,
  verifyMd: 32_000,
  command: 1_000,
  listItems: 50,
  listItem: 200,
  memoryRules: 100,
  memoryRuleText: 500,
  feedbackNote: 300,
  secretNames: 50,
  findingsPerRun: 30,
  title: 200,
  explanation: 3_000,
  reproScript: 12_000,
  output: 3_000,
  proofMedia: 6,
  /** All findings of a run as JSON, in bytes, below what the server reads in one request (`verifyFindingsThatFit`). */
  findingsJson: 180_000,
} as const;

export function defaultVerifyRepoConfig(target: VerifyMachineTarget = { kind: "cloud", shape: { kind: "linux", size: "small" } }): VerifyRepoConfig {
  return {
    enabled: false,
    trigger: "ready_for_review",
    cancelStaleOnPush: true,
    incrementalDeltaOnPush: true,
    autoResolveFixedThreads: true,
    singleUpdatingSummary: true,
    commentOnCleanPr: false,
    proofPolicy: "proven_and_verified",
    proofMode: "auto",
    checkRunMode: "advisory",
    filters: {
      branches: [], targetBranches: [], ignoreDrafts: true, ignoreBots: true, labels: [], authors: [],
      pathInclude: [], pathExclude: [], forkPolicy: "skip",
    },
    modelConfig: null,
    computeConfig: { target, pathBasedMachines: [], timeCapMinutes: 7, maxConcurrentRuns: 2, monthlyCreditCap: null },
    environmentConfig: {
      mode: "code_only", bootRecipe: null, verifyMd: null, readyCheckUrl: null, verifySecretNames: [], snapshotRefreshPolicy: "piggyback_on_drift",
    },
    customInstructions: "",
    memoryRules: [],
  };
}

/* ---- A run ---- */

export const VERIFY_STEP_IDS = ["snapshot_boot", "detectives", "scientist", "judge", "publish"] as const;
export type VerifyStepId = (typeof VERIFY_STEP_IDS)[number];
export const VERIFY_STEP_STATUSES = ["pending", "running", "done", "failed", "skipped"] as const;
export type VerifyStepStatus = (typeof VERIFY_STEP_STATUSES)[number];

export type VerifyRunStep = {
  id: VerifyStepId;
  status: VerifyStepStatus;
  startedAt: number | null;
  endedAt: number | null;
  /** One short line for a person. */
  detail: string | null;
};

export const VERIFY_RUN_STATUSES = ["queued", "running", "completed", "failed", "cancelled", "skipped"] as const;
export type VerifyRunStatus = (typeof VERIFY_RUN_STATUSES)[number];
export const isVerifyRunLive = (status: VerifyRunStatus): boolean => status === "queued" || status === "running";

export type VerifyRunTrigger = "opened" | "push" | "ready_for_review" | "comment" | "manual";

export type VerifyChatRole = "detective" | "scientist" | "judge";
/** One agent chat of a run. */
export type VerifyRunChat = { sessionId: string; role: VerifyChatRole; label: string };

export const VERIFY_TIERS = ["PROVEN", "VERIFIED_STATIC"] as const;
/** `PROVEN`: a script failed twice on the pull request and passed twice without it. `VERIFIED_STATIC`: read and confirmed, not run. */
export type VerifyTier = (typeof VERIFY_TIERS)[number];
export const VERIFY_SEVERITIES = ["critical", "high", "medium"] as const;
export type VerifySeverity = (typeof VERIFY_SEVERITIES)[number];
export const VERIFY_FEEDBACK = ["intended_behavior", "helpful"] as const;
export type VerifyFeedback = (typeof VERIFY_FEEDBACK)[number] | null;

export type VerifyProofMedia = { kind: "image" | "video"; url: string; caption?: string };

/** How a script that shows the bug is run again. The engine runs it, never the agent that wrote it. */
export type VerifyReproScript = { fileName: string; content: string; command: string };

export type VerifyFinding = {
  /** Stays the same while the same bug is open on the pull request. */
  id: string;
  tier: VerifyTier;
  severity: VerifySeverity;
  file: string;
  line: number;
  endLine?: number;
  /** False: a caller or file the pull request did not change. It goes in the summary, not on a line. */
  inDiff: boolean;
  title: string;
  explanation: string;
  reproScript?: VerifyReproScript;
  headOutput?: string;
  baseOutput?: string;
  proofMedia?: VerifyProofMedia[];
  githubThreadId?: string;
  resolvedAt?: number;
  feedback?: VerifyFeedback;
};

/** What running an earlier finding's script again on the new commit said. */
export type VerifyRecheck = { findingId: string; status: "fixed" | "still_failing" | "unknown" };

export type VerifyPublishOutcome = {
  publishedAt: number;
  checkRunId: number | null;
  /** The GitHub App has no "Checks: write" on this repository yet. The review is posted all the same. */
  checksPermissionMissing: boolean;
  /** The summary this review wrote, new or over an older one. Null when it left that one alone. */
  summaryCommentId: number | null;
  inlineCount: number;
  resolvedThreadCount: number;
  /** The pull request moved on or closed before the review was posted, so nothing was. */
  stale?: boolean;
};

export type VerifyRun = {
  id: string;
  /** `owner/name`, as GitHub spells it. */
  repo: string;
  prNumber: number;
  prTitle: string;
  prUrl: string;
  author: string | null;
  isFork: boolean;
  headSha: string;
  baseSha: string;
  headRef: string;
  baseRef: string;
  trigger: VerifyRunTrigger;
  status: VerifyRunStatus;
  steps: VerifyRunStep[];
  chats: VerifyRunChat[];
  target: VerifyMachineTarget;
  /** The computer that took the run, and the lane there. */
  machineKey: string | null;
  laneId: string | null;
  rechecks: VerifyRecheck[];
  publish: VerifyPublishOutcome | null;
  /** The registry id of the model its computer used. Null: not known yet, or an older review. */
  modelId?: string | null;
  /** The bugs it found that nobody called intended. Only in `VerifyHome`; an older server leaves it out. */
  bugs?: { proven: number; read: number };
  creditsMilli: number;
  error: string | null;
  /** The run that replaced this one. */
  supersededBy: string | null;
  createdAt: number;
  startedAt: number | null;
  endedAt: number | null;
  updatedAt: number;
};

/** `GET /cloud/verify/runs/:runId`. */
export type VerifyRunDetail = {
  run: VerifyRun;
  findings: VerifyFinding[];
  /** What the repository's settings let Verify show. Missing from an older server. */
  proofPolicy?: VerifyProofPolicy;
};

/* ---- The page ---- */

export const VERIFY_SNAPSHOT_HEALTH = ["fresh", "stale", "boot_failed", "none"] as const;
export type VerifySnapshotHealth = (typeof VERIFY_SNAPSHOT_HEALTH)[number];
export type VerifySnapshotState = { health: VerifySnapshotHealth; checkedAt: number | null; sha: string | null; detail: string | null };

export type VerifyRepoSummary = {
  repo: string;
  config: VerifyRepoConfig;
  snapshot: VerifySnapshotState;
  lastRun: VerifyRun | null;
  openFindings: number;
  creditsThisMonthMilli: number;
  updatedAt: number;
};

export type VerifyStats = { runsThisMonth: number; bugsFound: number; bugsProven: number; bugsFixed: number; creditsThisMonthMilli: number };
export type VerifyAvailableRepo = { repo: string; private: boolean; defaultBranch: string | null };

export type VerifyCloudRates = Record<CloudTierId | "full_vm" | "mac", number>;

/** `GET /cloud/verify/home`. */
export type VerifyHome = {
  repos: VerifyRepoSummary[];
  recentRuns: VerifyRun[];
  stats: VerifyStats;
  /** Repositories the account's GitHub App sign-in can write to and that are not set up here. */
  availableRepos: VerifyAvailableRepo[];
  /** What a review uses on DAEX Cloud, in shown credits an hour. Always the full price: a review shows no ads. Your own computers use none. */
  cloudRates: VerifyCloudRates;
  /** `not_connected`: GitHub is not connected to the account. `unavailable`: GitHub did not answer. */
  github: "ok" | "not_connected" | "unavailable";
  /** False: GitHub was not asked (`?available=0`), so `availableRepos` and `github` say nothing. */
  availableRead?: boolean;
};

/* ---- What the engine asks and tells the server ---- */

/** What a run's computer may hold (`verifySandboxPolicy`). The first two are always false. */
export type VerifySandboxPolicy = {
  personalGithubToken: false;
  personalVault: false;
  secretNames: string[];
  /** False: nothing of the pull request is run, only read. */
  runsCode: boolean;
};

/** Everything a computer needs for the run it took. */
export type VerifyRunAssignment = {
  run: VerifyRun;
  config: VerifyRepoConfig;
  sandbox: VerifySandboxPolicy;
  /** Findings of earlier runs on this pull request that are still open. */
  priorFindings: VerifyFinding[];
  /** The commit the last finished review covered, for a review of only what is new. */
  lastReviewedSha: string | null;
  /** Where the target branch was then. A branch that was wound back since can put older code into the pull request. */
  lastReviewedBaseSha: string | null;
};

/** `POST /cloud/verify/claim`: this computer asks for the next waiting run of a repository, or for one run. */
export type VerifyClaimRequest = { machineKey: string; repo: string; runId?: string };
export type VerifyClaim = {
  assignment: VerifyRunAssignment | null;
  /** False: nothing of this repository runs on this computer, so it can stop asking for a while. */
  watch: boolean;
};

/**
 * `POST /cloud/verify/repos/:owner/:repo/runs`. The server reads the pull request at GitHub itself:
 * whether it comes from a fork decides if its code is run, so no client says so.
 */
export type VerifyRunRequest = { prNumber: number };

/**
 * `POST /cloud/verify/runs/:runId/update`, answered with the run as it is now. Every field is optional; what
 * is sent replaces what was there. A run that ended or was cancelled keeps what it had: read `status`.
 * Credits are not among them: the server counts them by its own clock.
 */
export type VerifyRunUpdate = {
  status?: "running" | "completed" | "failed" | "skipped";
  steps?: VerifyRunStep[];
  chats?: VerifyRunChat[];
  laneId?: string | null;
  modelId?: string;
  /** The newest commit of the target branch that the review really saw: it may have moved since the event. */
  baseSha?: string;
  findings?: VerifyFinding[];
  rechecks?: VerifyRecheck[];
  error?: string | null;
};

/** `POST /cloud/verify/repos/:owner/:repo/snapshot-health`. */
export type VerifySnapshotReport = {
  health: VerifySnapshotHealth;
  sha?: string | null;
  detail?: string | null;
  /** With a DAEX Cloud computer on clean main: may refresh the shared snapshot (`piggybackSnapshotRefresh`). */
  piggyback?: VerifySnapshotPiggyback | null;
};

export type VerifySnapshotPiggyback = {
  instanceId: string;
  /** The branch checked out now, and the repository's default one. */
  branch: string;
  defaultBranch: string;
  /** No changed or untracked file in the checkout. */
  clean: boolean;
  /** Any commit of a pull request was ever checked out on this computer. */
  untrustedCodeSeen: boolean;
  lockfileChanged: boolean;
  commitsBehind: number;
  setupKey?: string;
};

/** The person's answer to a finding. `intended_behavior` saves a rule: `note`, else one made from the finding. */
export type VerifyFeedbackRequest = { feedback: VerifyFeedback; note?: string };
export type VerifyFeedbackAnswer = { finding: VerifyFinding; memoryRules: VerifyMemoryRule[] };
export type VerifySavedRepo = { repo: string; config: VerifyRepoConfig };

/* ---- The engine on a computer (`window.ade.verify`, the `verify.*` actions) ---- */

/** What the project's files say about starting it. A proposal: nothing is saved until the person does. */
export type VerifyEnvironmentProposal = Pick<VerifyEnvironmentConfig, "mode" | "bootRecipe" | "readyCheckUrl" | "verifyMd"> & {
  /** What was found, one sentence each. */
  evidence: string[];
};

export type VerifyBootTier = {
  /** It listens, its first page has content, its ready address says yes, its smoke commands pass. */
  tier: "port" | "content" | "health" | "smoke";
  /** `skipped`: nothing is set up for it, or an earlier one failed. */
  status: "passed" | "failed" | "skipped";
  detail: string | null;
};
export type VerifyBootTest = {
  /** With every step `skipped`: the install steps passed and no app is set up to start. */
  ok: boolean;
  tiers: VerifyBootTier[];
  /** Why it stopped before the app started, such as a failed install. */
  detail: string | null;
};
/** Settings to test before they are saved. Left out: the saved ones. */
export type VerifyBootTestRequest = Partial<Pick<VerifyEnvironmentConfig, "bootRecipe" | "readyCheckUrl" | "verifySecretNames">>;

/** What the engine of one project on one computer does now. */
export type VerifyEngineStatus = {
  /** `owner/name` of the project's GitHub repository, or null. */
  repo: string | null;
  machineKey: string | null;
  signedIn: boolean;
  /** Reviews of this repository run on this computer. */
  watching: boolean;
  running: Array<{ runId: string; prNumber: number; step: VerifyStepId | null; startedAt: number }>;
  lastCheckedAt: number | null;
  /** Why the last check for work failed, or null. */
  problem: string | null;
};

/* ---- Between the webhook relay and the server, with their shared secret ---- */

/** `POST /cloud/internal/verify-event`: something happened on a pull request. */
export type VerifyIngressEvent = {
  /** `comment`: someone with write access wrote `@daex verify`. Its `headSha` is empty until the server asks (`needsPull`). */
  kind: "opened" | "push" | "ready_for_review" | "comment" | "closed";
  deliveryId: string;
  repo: string;
  prNumber: number;
  title: string;
  author: string | null;
  authorIsBot: boolean;
  draft: boolean;
  isFork: boolean;
  headSha: string;
  baseSha: string;
  headRef: string;
  baseRef: string;
  labels: string[];
  /** When GitHub last changed the pull request, so a delivery that comes late is known. 0: not said. */
  pullUpdatedAt: number;
  /** Sent only when the server asked for it (`needsPaths`). */
  changedPaths?: string[];
};

export type VerifyIngressResult = {
  enabled: boolean;
  /** The relay reads the pull request at GitHub and asks again with its commits, branches and labels. */
  needsPull?: boolean;
  /** The repository's rules name files: the relay reads the pull request's file list and asks again. */
  needsPaths?: boolean;
  runId?: string | null;
  reason?: string;
};

/** `POST /github/verify/publish` on the relay, the only holder of the GitHub App's key. */
export type VerifyPublishRequest = {
  run: VerifyRun;
  findings: VerifyFinding[];
  /** Bugs an earlier review saw fixed, whose threads may still be open. */
  fixedEarlier: string[];
  config: Pick<VerifyRepoConfig, "proofPolicy" | "checkRunMode" | "commentOnCleanPr" | "singleUpdatingSummary" | "autoResolveFixedThreads"> & Partial<Pick<VerifyRepoConfig, "proofMode">>;
  runLink: string;
};
export type VerifyPublishResult = { outcome: VerifyPublishOutcome; threads: Array<{ findingId: string; threadId: string }> };

/* ---- Reading untrusted input ---- */

export type VerifyParse<T> = { ok: true; value: T } | { ok: false; message: string };

class Refused extends Error {}
const refuse = (message: string): never => { throw new Refused(message); };
type Fields = Record<string, unknown>;
const isFields = (value: unknown): value is Fields => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const fieldsOf = (value: unknown, what: string): Fields => (value === undefined ? {} : isFields(value) ? value : refuse(`${what} must be an object.`));
const flag = (value: unknown, fallback: boolean, what: string): boolean =>
  value === undefined ? fallback : typeof value === "boolean" ? value : refuse(`${what} must be true or false.`);
const oneOf = <T extends string>(value: unknown, allowed: readonly T[], fallback: T, what: string): T =>
  value === undefined ? fallback : allowed.find((entry) => entry === value) ?? refuse(`${what} must be one of ${allowed.join(", ")}.`);
const whole = (value: unknown, { min, max }: { min: number; max: number }, fallback: number, what: string): number =>
  value === undefined ? fallback
    : typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max ? value
      : refuse(`${what} must be a whole number from ${min} to ${max}.`);
/** Text kept as written, control characters other than tab and line breaks aside. */
const textOf = (value: unknown, max: number, what: string): string => {
  if (typeof value !== "string") return refuse(`${what} must be text.`);
  // eslint-disable-next-line no-control-regex -- control characters are what this removes
  const clean = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
  return clean.length <= max ? clean : refuse(`${what} is longer than ${max} characters.`);
};
const optionalText = (value: unknown, max: number, what: string): string | null => (value == null ? null : textOf(value, max, what).trim() || null);
const list = (value: unknown, what: string, max: number = VERIFY_LIMITS.listItems): unknown[] =>
  value === undefined ? [] : !Array.isArray(value) ? refuse(`${what} must be a list.`) : value.length > max ? refuse(`${what} has more than ${max} entries.`) : value;
const words = (value: unknown, what: string, fallback: string[], maxLength: number = VERIFY_LIMITS.listItem): string[] =>
  value === undefined ? fallback : [...new Set(list(value, what).map((entry) => textOf(entry, maxLength, what).trim()).filter(Boolean))];

/** Commands in their order. The same one twice is run twice. */
const commands = (value: unknown, what: string): string[] =>
  value === undefined ? [] : list(value, what).map((entry) => textOf(entry, VERIFY_LIMITS.command, what).trim()).filter(Boolean);

/** An environment variable's name: no `=`, so a value can't be saved here by mistake. */
const SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const MACHINE_KEY = /^[A-Za-z0-9._:-]{1,160}$/;
const LINUX_SIZE = /^(?:small|medium|large|xlarge|c-\d{1,3}x\d{1,4}|vm-\d{1,3}x\d{1,4})$/;
export const VERIFY_ID = /^[A-Za-z0-9_-]{1,80}$/;
export const VERIFY_SHA = /^[0-9a-f]{40}$/;

function shapeOf(value: unknown): VerifyCloudShape {
  const { kind, size } = fieldsOf(value, "The DAEX Cloud computer");
  if (kind === "full_vm" || kind === "mac") return { kind };
  if (kind === "linux" && typeof size === "string" && LINUX_SIZE.test(size)) return { kind, size: size as CloudSizeId };
  return refuse("Pick a DAEX Cloud size.");
}

function targetOf(value: unknown): VerifyMachineTarget {
  const given = fieldsOf(value, "The computer");
  if (given.kind === "cloud") return { kind: "cloud", shape: shapeOf(given.shape) };
  if (given.kind !== "own_machine") return refuse("Pick where Verify runs.");
  const machineKey = typeof given.machineKey === "string" && MACHINE_KEY.test(given.machineKey) ? given.machineKey : refuse("Pick one of your computers.");
  return { kind: "own_machine", machineKey, ...(given.cloudFallback == null ? {} : { cloudFallback: shapeOf(given.cloudFallback) }) };
}

function modelOf(value: unknown): ModelConfig | null {
  if (value == null) return null;
  const given = fieldsOf(value, "The model");
  const modelId = optionalText(given.modelId, 300, "The model") ?? refuse("Pick a model.");
  const text = (key: "provider" | "presetId" | "credentialId") => {
    const found = optionalText(given[key], 300, "The model's provider");
    return found ? { [key]: found } : {};
  };
  const thinkingLevel = given.thinkingLevel == null ? null
    : THINKING_LEVELS.find((level): level is ThinkingLevel => level === given.thinkingLevel) ?? refuse("That reasoning level does not exist.");
  return { modelId, ...text("provider"), ...text("presetId"), ...text("credentialId"), ...(thinkingLevel ? { thinkingLevel } : {}) };
}

function recipeOf(value: unknown): VerifyBootRecipe | null {
  if (value == null) return null;
  const given = fieldsOf(value, "The start steps");
  return {
    install: commands(given.install, "The install commands"),
    start: optionalText(given.start, VERIFY_LIMITS.command, "The start command"),
    smoke: commands(given.smoke, "The smoke commands"),
    port: given.port == null ? null : whole(given.port, { min: 1, max: 65_535 }, 0, "The port"),
  };
}

/** An address on the computer that runs the app. Any other host could send the app's answers, or a request with a secret, elsewhere. */
function readyUrlOf(value: unknown): string | null {
  const text = optionalText(value, 500, "The ready check address");
  if (!text) return null;
  let url: URL;
  try { url = new URL(text); } catch { return refuse("The ready check address is not a web address."); }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  return (url.protocol === "http:" || url.protocol === "https:") && local && !url.username ? url.href : refuse("The ready check address must be on localhost.");
}

export function parseVerifyMemoryRules(value: unknown): VerifyMemoryRule[] {
  return list(value, "The learned rules", VERIFY_LIMITS.memoryRules).map((entry) => {
    const given = fieldsOf(entry, "A learned rule");
    const text = optionalText(given.text, VERIFY_LIMITS.memoryRuleText, "A learned rule") ?? refuse("A learned rule needs text.");
    const id = typeof given.id === "string" && VERIFY_ID.test(given.id) ? given.id : refuse("A learned rule needs an id.");
    const source = (key: "sourceRunId" | "sourceFindingId") => (typeof given[key] === "string" && VERIFY_ID.test(given[key]) ? { [key]: given[key] } : {});
    return { id, text, createdAt: typeof given.createdAt === "number" && Number.isSafeInteger(given.createdAt) ? given.createdAt : 0, ...source("sourceRunId"), ...source("sourceFindingId") };
  });
}

/**
 * A repository's settings from a client or a stored row. What is left out keeps `base`'s
 * value (the saved settings, else the defaults); a wrong value is refused with a sentence.
 */
export function parseVerifyRepoConfig(raw: unknown, base: VerifyRepoConfig = defaultVerifyRepoConfig()): VerifyParse<VerifyRepoConfig> {
  try {
    const given = isFields(raw) ? raw : refuse("The settings could not be read.");
    const filters = fieldsOf(given.filters, "The filters");
    const compute = fieldsOf(given.computeConfig, "The computer settings");
    const environment = fieldsOf(given.environmentConfig, "The environment");
    const secretNames = list(environment.verifySecretNames, "The secret names", VERIFY_LIMITS.secretNames).map((name) =>
      typeof name === "string" && SECRET_NAME.test(name) ? name : refuse("Save only the names of secrets here, never their values."));
    const environmentConfig: VerifyEnvironmentConfig = {
      mode: oneOf(environment.mode, VERIFY_ENVIRONMENT_MODES, base.environmentConfig.mode, "The environment"),
      bootRecipe: environment.bootRecipe === undefined ? base.environmentConfig.bootRecipe : recipeOf(environment.bootRecipe),
      verifyMd: environment.verifyMd === undefined ? base.environmentConfig.verifyMd : optionalText(environment.verifyMd, VERIFY_LIMITS.verifyMd, "VERIFY.md"),
      readyCheckUrl: environment.readyCheckUrl === undefined ? base.environmentConfig.readyCheckUrl : readyUrlOf(environment.readyCheckUrl),
      verifySecretNames: environment.verifySecretNames === undefined ? base.environmentConfig.verifySecretNames : [...new Set(secretNames)],
      snapshotRefreshPolicy: oneOf(environment.snapshotRefreshPolicy, VERIFY_SNAPSHOT_REFRESH_POLICIES, base.environmentConfig.snapshotRefreshPolicy, "The snapshot refresh"),
    };
    // Backwards compatibility for pre-proofMode repositories: if a saved config omits `proofMode`
    // while carrying a bootable app recipe explicitly switched to `environmentConfig.mode: "code_only"`,
    // preserve `proofMode: "code_only"` so saving app settings does not silently re-enable app booting.
    const legacyCodeOnlyApp = given.proofMode === undefined
      && given.environmentConfig !== undefined
      && environmentConfig.mode === "code_only"
      && Boolean(environmentConfig.bootRecipe?.start && environmentConfig.bootRecipe?.port);
    const defaultProofMode: VerifyProofMode = legacyCodeOnlyApp ? "code_only" : base.proofMode;
    return {
      ok: true,
      value: {
        enabled: flag(given.enabled, base.enabled, "Enabled"),
        trigger: oneOf(given.trigger, VERIFY_TRIGGER_PRESETS, base.trigger, "The trigger"),
        cancelStaleOnPush: flag(given.cancelStaleOnPush, base.cancelStaleOnPush, "Cancel on push"),
        incrementalDeltaOnPush: flag(given.incrementalDeltaOnPush, base.incrementalDeltaOnPush, "Review only what is new"),
        autoResolveFixedThreads: flag(given.autoResolveFixedThreads, base.autoResolveFixedThreads, "Resolve fixed threads"),
        singleUpdatingSummary: flag(given.singleUpdatingSummary, base.singleUpdatingSummary, "One summary"),
        commentOnCleanPr: flag(given.commentOnCleanPr, base.commentOnCleanPr, "Comment on a clean pull request"),
        proofPolicy: oneOf(given.proofPolicy, VERIFY_PROOF_POLICIES, base.proofPolicy, "The proof policy"),
        proofMode: oneOf(given.proofMode, VERIFY_PROOF_MODES, defaultProofMode, "The visual proof mode"),
        checkRunMode: oneOf(given.checkRunMode, VERIFY_CHECK_RUN_MODES, base.checkRunMode, "The check"),
        filters: {
          branches: words(filters.branches, "The branches", base.filters.branches),
          targetBranches: words(filters.targetBranches, "The target branches", base.filters.targetBranches),
          ignoreDrafts: flag(filters.ignoreDrafts, base.filters.ignoreDrafts, "Ignore drafts"),
          ignoreBots: flag(filters.ignoreBots, base.filters.ignoreBots, "Ignore bots"),
          labels: words(filters.labels, "The labels", base.filters.labels),
          authors: words(filters.authors, "The authors", base.filters.authors),
          pathInclude: words(filters.pathInclude, "The files", base.filters.pathInclude),
          pathExclude: words(filters.pathExclude, "The left-out files", base.filters.pathExclude),
          forkPolicy: oneOf(filters.forkPolicy, VERIFY_FORK_POLICIES, base.filters.forkPolicy, "The fork policy"),
        },
        modelConfig: given.modelConfig === undefined ? base.modelConfig : modelOf(given.modelConfig),
        computeConfig: {
          target: compute.target === undefined ? base.computeConfig.target : targetOf(compute.target),
          pathBasedMachines: compute.pathBasedMachines === undefined ? base.computeConfig.pathBasedMachines
            : list(compute.pathBasedMachines, "The computers by file").map((entry) => {
              const row = fieldsOf(entry, "A computer by file");
              const paths = words(row.paths, "The files", []);
              return { paths: paths.length ? paths : refuse("Say which files use that computer."), target: targetOf(row.target) };
            }),
          timeCapMinutes: whole(compute.timeCapMinutes, VERIFY_LIMITS.timeCapMinutes, base.computeConfig.timeCapMinutes, "The time cap"),
          maxConcurrentRuns: whole(compute.maxConcurrentRuns, VERIFY_LIMITS.maxConcurrentRuns, base.computeConfig.maxConcurrentRuns, "Runs at once"),
          monthlyCreditCap: compute.monthlyCreditCap === undefined ? base.computeConfig.monthlyCreditCap
            : compute.monthlyCreditCap === null ? null : whole(compute.monthlyCreditCap, VERIFY_LIMITS.monthlyCreditCap, 0, "The monthly credit cap"),
        },
        environmentConfig,
        customInstructions: given.customInstructions === undefined ? base.customInstructions : textOf(given.customInstructions, VERIFY_LIMITS.customInstructions, "The instructions"),
        memoryRules: given.memoryRules === undefined ? base.memoryRules : parseVerifyMemoryRules(given.memoryRules),
      },
    };
  } catch (error) {
    if (error instanceof Refused) return { ok: false, message: error.message };
    throw error;
  }
}

/** A path inside the repository: no drive, no `..`, forward slashes. */
export function verifyRepoPath(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const path = value.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  // eslint-disable-next-line no-control-regex -- a control character never belongs in a path shown on GitHub
  if (!path || path.length > 500 || path.startsWith("/") || /^[A-Za-z]:/.test(path) || /[\u0000-\u001f]/.test(path)) return null;
  return path.split("/").some((part) => part === ".." || part === "") ? null : path;
}

const clip = (value: unknown, max: number): string => (typeof value === "string" ? value.slice(0, max) : "");

/**
 * Validates and normalizes untrusted proof media entries: HTTPS only, no credentials or
 * Markdown-breaking characters in URLs, control characters stripped from captions, bounded count.
 */
export function sanitizeVerifyProofMedia(value: unknown, maxItems: number = VERIFY_LIMITS.proofMedia): VerifyProofMedia[] {
  if (!Array.isArray(value)) return [];
  const limit = Math.max(0, maxItems);
  const seen = new Set<string>();
  const kept: VerifyProofMedia[] = [];
  for (const entry of value) {
    if (kept.length >= limit) break;
    if (!isFields(entry) || (entry.kind !== "image" && entry.kind !== "video") || typeof entry.url !== "string" || entry.url.length > 1_000) continue;
    try {
      const url = new URL(entry.url.trim());
      // The address goes into Markdown: a character that ends a link there is refused, not escaped.
      if (url.protocol !== "https:" || url.username || url.password || /[\s()<>"'\\]/.test(url.href)) continue;
      // eslint-disable-next-line no-control-regex -- control characters never belong in a caption
      const caption = typeof entry.caption === "string" ? entry.caption.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 200) : "";
      // Deduplicate by (kind, url, caption) so identical HEAD/BASE captures reusing one hosted URL keep both captions.
      const dedupeKey = `${entry.kind}\0${url.href}\0${caption}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      kept.push({ kind: entry.kind, url: url.href, ...(caption ? { caption } : {}) });
    } catch {
      continue;
    }
  }
  return kept;
}

/** One finding from the engine, each text cut to its limit, or null when it does not name a place in the repository. */
export function parseVerifyFinding(raw: unknown): VerifyFinding | null {
  if (!isFields(raw)) return null;
  const file = verifyRepoPath(raw.file);
  const tier = VERIFY_TIERS.find((entry) => entry === raw.tier);
  const severity = VERIFY_SEVERITIES.find((entry) => entry === raw.severity);
  const title = clip(raw.title, VERIFY_LIMITS.title).replace(/\s+/g, " ").trim();
  if (!file || !tier || !severity || !title || typeof raw.id !== "string" || !VERIFY_ID.test(raw.id)) return null;
  if (typeof raw.line !== "number" || !Number.isSafeInteger(raw.line) || raw.line < 1) return null;
  const endLine = typeof raw.endLine === "number" && Number.isSafeInteger(raw.endLine) && raw.endLine > raw.line ? raw.endLine : null;
  const script = isFields(raw.reproScript) ? raw.reproScript : null;
  const fileName = verifyRepoPath(script?.fileName);
  const media = sanitizeVerifyProofMedia(raw.proofMedia);
  // A script too long to keep whole would not run again: it is left out, never cut.
  const content = typeof script?.content === "string" && script.content.length <= VERIFY_LIMITS.reproScript ? script.content : "";
  const command = typeof script?.command === "string" && script.command.length <= VERIFY_LIMITS.command ? script.command.trim() : "";
  return {
    id: raw.id, tier, severity, file, line: raw.line, ...(endLine ? { endLine } : {}), inDiff: raw.inDiff === true,
    title, explanation: clip(raw.explanation, VERIFY_LIMITS.explanation).trim(),
    ...(fileName && content && command ? { reproScript: { fileName, content, command } } : {}),
    ...(typeof raw.headOutput === "string" && raw.headOutput ? { headOutput: clip(raw.headOutput, VERIFY_LIMITS.output) } : {}),
    ...(typeof raw.baseOutput === "string" && raw.baseOutput ? { baseOutput: clip(raw.baseOutput, VERIFY_LIMITS.output) } : {}),
    ...(media.length ? { proofMedia: media } : {}),
  };
}

/** As many findings as one request holds, in the order given. A script is left out before a finding is. */
export function verifyFindingsThatFit(findings: readonly VerifyFinding[]): VerifyFinding[] {
  const kept = findings.slice(0, VERIFY_LIMITS.findingsPerRun).map((finding) => ({ ...finding }));
  const size = () => new TextEncoder().encode(JSON.stringify(kept)).byteLength;
  for (let at = kept.length - 1; at >= 0 && size() > VERIFY_LIMITS.findingsJson; at -= 1) {
    const { reproScript: _script, headOutput: _head, baseOutput: _base, ...rest } = kept[at]!;
    kept[at] = rest;
  }
  while (kept.length && size() > VERIFY_LIMITS.findingsJson) kept.pop();
  return kept;
}

export const pendingVerifySteps = (): VerifyRunStep[] =>
  VERIFY_STEP_IDS.map((id) => ({ id, status: "pending", startedAt: null, endedAt: null, detail: null }));

/** The steps as one list in their fixed order, from what a computer sent. */
export function parseVerifySteps(raw: unknown): VerifyRunStep[] | null {
  if (!Array.isArray(raw)) return null;
  const at = (value: unknown): number | null => (typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null);
  return pendingVerifySteps().map((step) => {
    const given = raw.find((entry): entry is Fields => isFields(entry) && entry.id === step.id);
    const status = VERIFY_STEP_STATUSES.find((entry) => entry === given?.status);
    return given && status ? { id: step.id, status, startedAt: at(given.startedAt), endedAt: at(given.endedAt), detail: clip(given.detail, 300).trim() || null } : step;
  });
}
