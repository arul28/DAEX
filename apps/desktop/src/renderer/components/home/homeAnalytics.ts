import type {
  HomeChecklistStep,
  HomeCheckoutMode,
  HomeFirstPageCard,
  HomeFirstPageGroup,
  HomeLandingGateMode,
  HomePromptDestination,
  HomeSamplePrompt,
  HomeSamplePromptGroup,
  ProductAnalyticsPropertyValue,
  WebNoMachineHomeCta,
  WebNoMachineHomeSurface,
} from "../../../shared/types/productAnalytics";
export type { WebNoMachineHomeCta, WebNoMachineHomeSurface };
import { registerAccountOwnedCache } from "../../state/accountOwnedCaches";
import { waitingSitePrompt } from "../../lib/sitePromptArrival";
import { sitePromptInBox, sitePromptWasTaken } from "../../lib/sitePromptBox";
import type { HomeWidgetType } from "./homeLayout";

/**
 * The dev home's adoption facts (`docs/logging.md`): which machine-level top
 * tab an installation opens, which home widgets it adds, where prompts sent
 * from the Home prompt box go, and the Focus Home zero-GitHub onboarding
 * funnel (landing seen, prompt attempted/blocked/sent, instant hosted project
 * created, and cloud chat auto-opened).
 *
 * Coarse and closed: categorical enums, booleans, and numeric durations only.
 * Never a URL, prompt text, project/repo name, file path, or computer name.
 */
const DAY_MS = 24 * 60 * 60_000;
const MINUTE_MS = 60_000;

function capture(
  action: string,
  properties: Record<string, ProductAnalyticsPropertyValue>,
  dedupeKey: string,
  minimumIntervalMs: number,
): void {
  void window.ade?.analytics?.capture({
    event: "ade_feature_used",
    properties: { feature: "home", action, source: "renderer_route", ...properties },
    dedupeKey,
    minimumIntervalMs,
  }).catch(() => undefined);
}

/**
 * The first page this account saw here (`homeFirstPageGroupFor`). The events after it carry the group
 * too, so the two pages can be compared. Null for an account that never had an empty Home here.
 */
let firstPageGroup: HomeFirstPageGroup | null = null;
registerAccountOwnedCache("home: first page group", () => {
  firstPageGroup = null;
});
const FIRST_PAGE_KEY = "ade.home.firstPage.v1";
/** `shown`: the first page on screen now, or null on a Home with projects, where the one this browser kept stands. */
export function noteHomeFirstPage(userId: string, shown: HomeFirstPageGroup | null): void {
  const key = `${FIRST_PAGE_KEY}:${userId}`;
  try {
    if (shown && window.localStorage.getItem(key) !== shown) window.localStorage.setItem(key, shown);
    const kept = shown ?? window.localStorage.getItem(key);
    firstPageGroup = kept === "new" || kept === "classic" ? kept : null;
  } catch {
    if (shown) firstPageGroup = shown;
  }
}
const firstPageProps = (): { first_page_group?: HomeFirstPageGroup } => (firstPageGroup ? { first_page_group: firstPageGroup } : {});

/** Marks what a prompt from daex.dev did, apart from one typed here. */
const sitePromptProps = (): { site_prompt?: true } => (sitePromptInBox() ? { site_prompt: true } : {});

/** The Browser, Music or Verify top tab joined the tab strip. */
export function captureHomeTabOpened(tab: "browser" | "music" | "verify"): void {
  const outcome = `tab_${tab}`;
  capture("tab_opened", { outcome }, `home_tab_opened:${outcome}`, DAY_MS);
}

/** A widget was added to the home page. */
export function captureHomeWidgetAdded(type: HomeWidgetType): void {
  const outcome = `widget_${type.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)}`;
  capture("widget_added", { outcome }, `home_widget_added:${outcome}`, DAY_MS);
}

/**
 * A prompt left the Home prompt box for a chat, by where it went. At most one
 * event per destination kind per installation per UTC day (4 in all).
 */
export function captureHomePromptSent(destination: "local" | "remote" | "cloud" | "personal"): void {
  const outcome = `dest_${destination}`;
  capture("prompt_sent", { outcome }, `home_prompt_sent:${outcome}`, DAY_MS);
}

/** Bucketed project count for Focus Home landing telemetry. */
export function homeProjectCountBucket(count: number): "0" | "1" | "2_5" | "6_plus" {
  if (count <= 0) return "0";
  if (count === 1) return "1";
  return count <= 5 ? "2_5" : "6_plus";
}

/** Maps a model id / family string into the closed `model_family` allowlist. */
export function coarseHomeModelFamily(
  modelId: string | null | undefined,
  family: string | null | undefined,
): string {
  const id = (modelId ?? "").trim().toLowerCase();
  const fam = (family ?? "").trim().toLowerCase();
  if (id.includes("opus")) return "claude_opus";
  if (id.includes("haiku")) return "claude_haiku";
  if (id.includes("sonnet") || fam === "claude" || fam === "anthropic") return "claude_sonnet";
  if (id.includes("gpt-5") || id.includes("gpt_5") || id.includes("codex")) return "gpt_5";
  if (id.startsWith("o1") || id.startsWith("o3") || id.startsWith("o4") || fam === "openai" || fam === "codex") {
    return "openai_reasoning";
  }
  if (id.includes("cursor")) return "cursor";
  if (fam === "gemini" || fam === "google" || id.includes("gemini")) return "gemini";
  if (fam === "grok" || fam === "xai" || id.includes("grok")) return "grok";
  if (fam === "muse" || id.includes("muse")) return "muse";
  if (fam === "local" || fam === "lmstudio" || fam === "ollama") return "local";
  return "other";
}

/** Focus Home landing seen after project hydration (once per UTC day per state). */
export function captureHomeLandingSeen(args: {
  hasProjects: boolean;
  projectCount: number;
  freeGithubGateMode: HomeLandingGateMode;
  /** Which half of the sample prompts test this Home is in; null when it has projects. */
  samplePromptGroup: HomeSamplePromptGroup | null;
  /** Which first page this empty Home shows; null when it has projects, or no account to choose by. */
  firstPageGroup: HomeFirstPageGroup | null;
  userId: string | null;
}): void {
  const bucket = homeProjectCountBucket(args.projectCount);
  // Home opened for a prompt from daex.dev, in its box already or about to be: the first-page tests leave it out.
  const forSitePrompt = sitePromptWasTaken() || (args.userId !== null && waitingSitePrompt(args.userId) !== null);
  capture(
    "home_landing_seen",
    {
      outcome: "opened",
      has_projects: args.hasProjects,
      project_count_bucket: bucket,
      free_github_gate_mode: args.freeGithubGateMode,
      ...(args.samplePromptGroup ? { sample_prompt_group: args.samplePromptGroup } : {}),
      ...(args.firstPageGroup ? { first_page_group: args.firstPageGroup } : {}),
      ...(forSitePrompt ? { site_prompt: true } : {}),
    },
    `home_landing_seen:${forSitePrompt ? "site:" : ""}${args.hasProjects ? "1" : "0"}:${bucket}:${args.freeGithubGateMode}:${args.samplePromptGroup ?? ""}:${args.firstPageGroup ?? ""}`,
    DAY_MS,
  );
}

/** A sample prompt was put in the Home prompt box (which one, never its text). */
export function captureHomeSamplePrompt(sample: HomeSamplePrompt): void {
  capture("home_sample_prompt_used", { outcome: "started", sample_prompt: sample }, `home_sample_prompt_used:${sample}`, MINUTE_MS);
}

/** A row or button on the new first page's cards: which one, never the repository or folder. */
export function captureHomeCardPressed(card: HomeFirstPageCard): void {
  capture("home_card_pressed", { outcome: "opened", first_page_card: card, ...firstPageProps() }, `home_card_pressed:${card}`, MINUTE_MS);
}

/** The "Get started" list: a step pressed (`started`), a step that ticked itself (`completed`), or the list closed. */
export function captureHomeChecklist(event: { outcome: "started" | "completed"; step: HomeChecklistStep } | { outcome: "dismissed" }): void {
  const step = "step" in event ? event.step : null;
  capture(
    "home_checklist",
    { outcome: event.outcome, ...(step ? { checklist_step: step } : {}), ...firstPageProps() },
    `home_checklist:${event.outcome}:${step ?? ""}`,
    MINUTE_MS,
  );
}

/** A repository or folder picked on the first page: its window opened, then it was added to the prompt box. */
export function captureHomeCodeImport(outcome: "opened" | "completed", kind: "repo" | "folder"): void {
  capture("home_code_import", { outcome, first_page_card: kind, ...firstPageProps() }, `home_code_import:${outcome}:${kind}`, MINUTE_MS);
}

/** Why a prompt that left the box didn't start a chat, in a closed set: never the message itself. */
const HOME_LAUNCH_REJECTIONS = ["git_missing", "initial_push_failed", "project_open_failed", "expired", "launch_not_applied", "launch_mismatch"] as const;
export type HomePromptBlockReason =
  | "no_destination" | "cloud_gate" | "account_notice" | "project_create_failed" | "send_blocked" | "other"
  | typeof HOME_LAUNCH_REJECTIONS[number];

export function homeLaunchRejectionReason(reason: string | null, making: boolean): HomePromptBlockReason {
  const known = HOME_LAUNCH_REJECTIONS.find((entry) => entry === reason);
  return known ?? (making ? "project_create_failed" : reason ? "send_blocked" : "other");
}

/** Focus Home prompt funnel: attempted, blocked, or sent. */
export function captureHomePromptFunnel(args: {
  stage: "attempted" | "blocked" | "sent";
  destination: HomePromptDestination;
  checkoutMode: HomeCheckoutMode;
  modelFamily: string;
  reason?: HomePromptBlockReason;
}): void {
  const action = args.stage === "attempted"
    ? "home_prompt_attempted"
    : args.stage === "blocked"
      ? "home_prompt_blocked"
      : "home_prompt_sent";
  const outcome = args.stage === "attempted"
    ? "started"
    : args.stage === "blocked"
      ? "blocked"
      : "completed";
  capture(
    action,
    {
      outcome,
      destination: args.destination,
      checkout_mode: args.checkoutMode,
      model_family: args.modelFamily,
      ...firstPageProps(),
      ...sitePromptProps(),
      ...(args.stage === "blocked" && args.reason ? { reason: args.reason } : {}),
    },
    `${action}:${args.destination}:${args.checkoutMode}:${args.reason ?? ""}`,
    args.stage === "blocked" ? 5 * MINUTE_MS : MINUTE_MS,
  );
}

/** Instant zero-GitHub DAEX-hosted project creation outcome and latency. */
export function captureInstantProjectCreated(args: {
  outcome: "completed" | "failed";
  durationMs: number;
  reason?: string;
}): void {
  capture(
    "instant_project_created",
    {
      outcome: args.outcome,
      duration_ms: Math.max(0, Math.round(args.durationMs)),
      ...firstPageProps(),
      ...sitePromptProps(),
      ...(args.outcome === "failed" && args.reason ? { reason: args.reason } : {}),
    },
    `instant_project_created:${args.outcome}:${args.reason ?? ""}`,
    MINUTE_MS,
  );
}

/** DAEX Web: how long a cloud chat that already runs took to show in the tab that sent it. */
export function captureCloudChatAutoOpened(args: {
  outcome: "opened" | "timed_out";
  waitMs: number;
}): void {
  capture(
    "cloud_chat_auto_opened",
    {
      outcome: args.outcome,
      wait_ms: Math.max(0, Math.round(args.waitMs)),
      ...firstPageProps(),
    },
    `cloud_chat_auto_opened:${args.outcome}`,
    MINUTE_MS,
  );
}

const seenNoMachineHomeSurfaces = new Set<string>();

/**
 * DAEX Web "no machine" Home surface impression (once per surface/state per
 * browser session and UTC day, guarding against StrictMode double-effects and
 * route remounts).
 */
export function captureWebNoMachineHomeSeen(args: {
  surface: WebNoMachineHomeSurface;
  hasProjects: boolean;
  projectCount: number;
  freeGithubGateMode: HomeLandingGateMode;
}): void {
  const bucket = homeProjectCountBucket(args.projectCount);
  const key = `${args.surface}:${args.hasProjects ? "1" : "0"}:${bucket}:${args.freeGithubGateMode}`;
  if (seenNoMachineHomeSurfaces.has(key)) return;
  seenNoMachineHomeSurfaces.add(key);
  capture(
    "web_no_machine_home_seen",
    {
      outcome: args.surface,
      has_projects: args.hasProjects,
      project_count_bucket: bucket,
      free_github_gate_mode: args.freeGithubGateMode,
    },
    `web_no_machine_home_seen:${key}`,
    DAY_MS,
  );
}

/** DAEX Web "no machine" Home CTA click or dismiss. */
export function captureWebNoMachineCtaClicked(cta: WebNoMachineHomeCta): void {
  capture(
    "web_no_machine_cta_clicked",
    { outcome: cta },
    `web_no_machine_cta_clicked:${cta}`,
    MINUTE_MS,
  );
}
