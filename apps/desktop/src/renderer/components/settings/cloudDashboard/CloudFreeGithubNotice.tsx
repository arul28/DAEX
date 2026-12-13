import { useCallback, useState } from "react";
import { CreditCard, GithubLogo } from "@phosphor-icons/react";
import {
  CLOUD_FREE_GITHUB_MIN_AGE_DAYS,
  cloudCatalogOf,
  cloudFreeGithubSentence,
  cloudFreePlanOf,
  formatCloudFreeGithubDay,
  type CloudAccountState,
  type CloudFreeModelsLock,
  type CloudFreePlanGithub,
} from "../../../../shared/adeCloud";
import { cloudUnitWords } from "../../../../shared/cloudUnitWords";
import { ipcErrorMessage } from "../../../lib/format";
import { navigateToAppTarget } from "../../../lib/openExternal";
import { refreshCloudAccount } from "../../../state/cloudAccountStore";
import { clearGithubCloudConnectIntent, markGithubCloudConnectIntent } from "../../../lib/githubCloudReturn";
import { startGithubAccountAppSignIn } from "../../../lib/useGithubAccountApp";
import { showToast } from "../../app/toast/toastStore";
import { Banner, type NoticeAction } from "../../ui/notice";
import { BRAND } from "../../../../shared/brand";
import {
  markFreePlanGithubHoldStarted,
  type GithubConnectEntrySurface,
  type GithubConnectMode,
} from "../../../onboarding/onboardingAnalytics";

/**
 * "500 free credits": the free plan's credits from the server's catalog, in
 * the account's own credit words. Null when the catalog names no amount. A
 * free account held for GitHub has 0 of 0 credits until it connects, so
 * every surface says what connecting unlocks instead of showing that zero.
 */
export function freeCreditsPhrase(account: CloudAccountState | null | undefined): string | null {
  const milli = cloudCatalogOf(account).plans.free?.includedMilli;
  if (typeof milli !== "number" || !Number.isFinite(milli) || milli <= 0) return null;
  const words = cloudUnitWords(account ?? null);
  return `${words.num(milli)} free ${words.noun}`;
}

/** "Connect GitHub to use your 500 free credits": the one line every no-GitHub surface shows. */
export function connectGithubForCreditsTitle(freeCredits: string | null | undefined): string {
  return `Connect GitHub to use your ${freeCredits ?? "free credits"}`;
}

/** Whether a free account's credits are held only because no GitHub is connected (its meter reads 0 of 0 then). */
export function isNoGithubHold(account: CloudAccountState | null | undefined): boolean {
  return freePlanGithubHold(account)?.reason === "no_github";
}

/** The hero's one short line while the GitHub rules hold the free hours; the plan card's notice says why and what to do. */
export function cloudFreeGithubHeroLine(github: CloudFreePlanGithub): string | null {
  switch (github.state) {
    case "no_github":
      return "Connect GitHub to use your free credits.";
    case "too_new":
      return github.oldEnoughAt != null
        ? `Free credits start ${formatCloudFreeGithubDay(github.oldEnoughAt)}.`
        : `Free credits start when your GitHub account is ${CLOUD_FREE_GITHUB_MIN_AGE_DAYS} days old.`;
    case "used":
      return "No free credits on this account yet.";
    case "checking":
      return "Checking your GitHub account for free credits.";
    default:
      return null;
  }
}

/**
 * One GitHub hold, whatever it holds: the free plan's credits
 * (`CloudFreePlanGithub`) or ADE Free Models (`CloudFreeModelsLock`). Both
 * come from the same rule on the account server (`freePlanGithub.ts`).
 */
export type CloudFreeGithubHoldFacts = {
  reason: "no_github" | "too_new" | "used" | "checking";
  oldEnoughAt: number | null;
  githubLogin: string | null;
  /** The server says a card saved with no charge lifts this hold now. */
  canUnlockWithCard: boolean;
  /** The server's sentence; null from an older server (the shared wording fills in). */
  sentence: string | null;
  /** "500 free credits" from the catalog (`freeCreditsPhrase`); null for Free Models or with no amount. */
  freeCredits?: string | null;
};

/** What the hold keeps: the free plan's credits (Settings, ADE Cloud) or ADE Free Models (the model picker). */
export type CloudFreeGithubHoldPurpose = "credits" | "free-models";

/** The free plan's GitHub hold on its credits, or null when nothing is held (or the account isn't on the free rules). */
export function freePlanGithubHold(account: CloudAccountState | null | undefined): CloudFreeGithubHoldFacts | null {
  if (!account || account.rules !== "free") return null;
  const github = cloudFreePlanOf(account).github;
  if (!github || github.state === "ok") return null;
  return {
    reason: github.state,
    oldEnoughAt: github.oldEnoughAt,
    githubLogin: github.githubLogin,
    canUnlockWithCard: github.canUnlockWithCard,
    sentence: github.sentence,
    freeCredits: freeCreditsPhrase(account),
  };
}

/** ADE Free Models' lock as a hold. */
export function freeModelsLockHold(lock: CloudFreeModelsLock): CloudFreeGithubHoldFacts {
  return {
    reason: lock.reason,
    oldEnoughAt: lock.oldEnoughAt ?? null,
    githubLogin: lock.githubLogin ?? null,
    canUnlockWithCard: lock.reason !== "checking" && lock.canUnlockWithCard,
    sentence: lock.sentence || null,
  };
}

/** The hold's title: what is held and why, in a few words. */
export function cloudFreeGithubHoldTitle(hold: CloudFreeGithubHoldFacts, purpose: CloudFreeGithubHoldPurpose): string {
  const who = hold.githubLogin ? `Your GitHub account ${hold.githubLogin}` : "Your GitHub account";
  switch (hold.reason) {
    case "no_github":
      return purpose === "credits" ? connectGithubForCreditsTitle(hold.freeCredits) : `Connect GitHub to unlock ${BRAND.NAME} Free Models`;
    case "too_new":
      return `${who} is new`;
    case "used":
      return purpose === "credits" ? "This GitHub account already has a free plan" : "This GitHub account is already in use";
    case "checking":
      return "Checking your GitHub account…";
  }
}

/** The hold's one sentence: the server's, else the shared wording (`cloudFreeGithubSentence`). */
export function cloudFreeGithubHoldDetail(hold: CloudFreeGithubHoldFacts, purpose: CloudFreeGithubHoldPurpose, plusIncludedMilli: number | null | undefined): string {
  // No GitHub yet: one calm line, the same on every surface (an older server's sentence said "wait").
  if (hold.reason === "no_github") {
    return purpose === "credits"
      ? NO_GITHUB_DETAIL
      : hold.canUnlockWithCard
        ? "One click on GitHub, or add a card (no charge)."
        : "One click on GitHub picks the repositories it can use.";
  }
  if (hold.sentence) {
    // A sentence that opens with the title ("Checking your GitHub account… …") says the rest only.
    const title = cloudFreeGithubHoldTitle(hold, purpose);
    const rest = hold.sentence.startsWith(title) ? hold.sentence.slice(title.length).trim() : "";
    return rest || hold.sentence;
  }
  if (purpose === "free-models") {
    return hold.reason === "checking"
      ? `${BRAND.NAME} Free Models unlock once the check is done. It runs again in a few minutes.`
      : `Add a card (no charge) to unlock ${BRAND.NAME} Free Models.`;
  }
  return cloudFreeGithubSentence(hold.reason, { oldEnoughAt: hold.oldEnoughAt, plusIncludedMilli: plusIncludedMilli ?? 0 }) ?? "";
}

/** The detail under "Connect GitHub to use your 500 free credits". */
export const NO_GITHUB_DETAIL = "Pick your repos on GitHub once, and the credits turn on.";

/**
 * The GitHub hold, drawn one way everywhere it shows: Settings' plan card,
 * the ADE Cloud draft above the prompt box, a sleeping lane computer's tool,
 * and the ADE Free Models unlock sheet. Its actions are the caller's (the
 * sheet puts them in its own footer). Account level, so no pin.
 */
export function CloudFreeGithubHold({
  hold,
  purpose,
  plusIncludedMilli,
  actions,
  busy = false,
  testId,
}: {
  hold: CloudFreeGithubHoldFacts;
  purpose: CloudFreeGithubHoldPurpose;
  plusIncludedMilli?: number | null;
  actions?: NoticeAction[];
  busy?: boolean;
  testId?: string;
}) {
  // Only a GitHub account whose free plan is someone else's warns; connecting GitHub, a new account or a check that runs again reads calm.
  const tone = hold.reason === "used" && purpose === "credits" ? "warning" : "info";
  return (
    <Banner
      layout="inline"
      testId={testId}
      model={{
        id: `cloud-free-github-${purpose}-${hold.reason}`,
        tone,
        icon: <GithubLogo />,
        busy: busy || hold.reason === "checking",
        title: cloudFreeGithubHoldTitle(hold, purpose),
        detail: cloudFreeGithubHoldDetail(hold, purpose, plusIncludedMilli),
        ...(actions && actions.length > 0 ? { actions } : {}),
        report: false,
      }}
    />
  );
}

/** Opens GitHub's settings from anywhere (a sheet opened outside the router too). */
export function openGithubSettings(): void {
  navigateToAppTarget({ kind: "settings", entryId: "integrations.github", machineId: null });
}

/**
 * "Connect GitHub", from anywhere: GitHub's one-screen Install & Authorize
 * (the account server picks the sign-in alone when the App is already
 * installed), on Desktop in the system browser and on the web in this tab,
 * returning to where the person was. No detour through Settings: a typed
 * draft stays put, and the return refreshes the credits and the
 * repositories (`finishGithubConnect`). `entry` says where the click came
 * from, for the funnel. Settings › GitHub opens only when this DAEX can't
 * start the sign-in at all (an older account server).
 */
export function connectGithubForCloud(entry: GithubConnectEntrySurface, options: { mode?: "auto" | "install" | "authorize" } = {}): void {
  const forced: GithubConnectMode | undefined = options.mode === "install" ? "install_and_auth" : options.mode === "authorize" ? "oauth_reauth" : undefined;
  markGithubCloudConnectIntent();
  markFreePlanGithubHoldStarted(entry, forced);
  if (typeof window.ade?.github?.startAccountAppSignIn !== "function") {
    openGithubSettings();
    return;
  }
  void startGithubAccountAppSignIn(() => {
    refreshCloudAccount();
  }, { mode: options.mode }).then((outcome) => {
    if (outcome === "in_progress") {
      showToast({ title: "Finish on GitHub", message: "A GitHub tab is already open for this. Finish there, or cancel it and try again." });
      return;
    }
    if (outcome === "failed") {
      clearGithubCloudConnectIntent();
      showToast({
        tone: "error",
        title: "Couldn't open GitHub",
        message: "Check your connection and try again.",
        actions: [{ label: "Other ways to connect", variant: "secondary", onClick: openGithubSettings }],
      });
    }
  });
}

export type CloudFreeUnlockOutcome = "unlocked" | "opened" | "failed";

/**
 * "Add a card (no charge)": Stripe's page to save a card opens in the browser
 * (`window.ade.cloud.openFreeUnlock`), or a card already on file does it at
 * once. Account level, so no pin. `toast` false leaves the telling to the
 * caller (the unlock sheet waits for the card in place).
 */
export function useCloudFreeUnlock({ purpose, toast = true, onUnlocked }: {
  purpose: CloudFreeGithubHoldPurpose;
  toast?: boolean;
  onUnlocked?: () => void;
}): { busy: boolean; addCard: () => Promise<CloudFreeUnlockOutcome> } {
  const [busy, setBusy] = useState(false);
  const what = purpose === "credits" ? "Your free credits" : `${BRAND.NAME} Free Models`;
  const addCard = useCallback(async (): Promise<CloudFreeUnlockOutcome> => {
    const open = window.ade?.cloud?.openFreeUnlock;
    if (!open) {
      showToast({ tone: "error", title: "Couldn't open the card page", message: `Add a card in ${BRAND.NAME} on your computer or in the web app.` });
      return "failed";
    }
    setBusy(true);
    try {
      const result = await open();
      if (result?.unlocked) {
        if (toast) showToast({ tone: "success", title: `${what} are on`, message: "The card already on file counts. You weren't charged." });
        refreshCloudAccount();
        onUnlocked?.();
        return "unlocked";
      }
      if (result?.opened) {
        if (toast) showToast({ title: "Save a card in your browser", message: `You won't be charged. ${what} start once it's saved.` });
        return "opened";
      }
      return "failed";
    } catch (error) {
      showToast({ tone: "error", title: "Couldn't open the card page", message: ipcErrorMessage(error) || "Try again in a moment." });
      return "failed";
    } finally {
      setBusy(false);
    }
  }, [onUnlocked, toast, what]);
  return { busy, addCard };
}

/**
 * The actions for a hold on the free plan's credits, where ADE Cloud is
 * used: a card when the server says it lifts the hold, GitHub's settings when
 * none is connected, the plans when this GitHub account's free plan is
 * someone else's, and a re-read while GitHub can't be asked.
 */
export function cloudFreeCreditsHoldActions(hold: CloudFreeGithubHoldFacts, handlers: {
  addCard: () => void;
  cardBusy: boolean;
  connectGithub: () => void;
  seePlans: () => void;
  checkAgain: () => void;
}): NoticeAction[] {
  const actions: NoticeAction[] = [];
  if (hold.canUnlockWithCard) {
    actions.push({ label: "Add a card (no charge)", variant: "primary", icon: <CreditCard />, busy: handlers.cardBusy, onClick: handlers.addCard });
  }
  if (hold.reason === "no_github") {
    // Connecting is the step that unlocks the credits; a card is the other way, after it.
    actions.unshift({
      label: "Connect GitHub",
      variant: "primary",
      icon: <GithubLogo />,
      onClick: handlers.connectGithub,
    });
    if (actions[1]) actions[1] = { ...actions[1], variant: "secondary" };
  }
  if (hold.reason === "used") actions.push({ label: "See plans", variant: "secondary", onClick: handlers.seePlans });
  if (hold.reason === "checking") actions.push({ label: "Check again", variant: "secondary", onClick: handlers.checkAgain });
  return actions;
}

/**
 * Why the free plan has no hours under its GitHub rules, with the one thing to
 * do about it: connect GitHub, add a card (no charge) or wait, or get a plan.
 * Sits at the top of the plan card. Account level, so no pin.
 */
export function CloudFreeGithubNotice({ account, onChanged }: { account: CloudAccountState; onChanged: () => void }) {
  const { busy, addCard } = useCloudFreeUnlock({ purpose: "credits", onUnlocked: onChanged });
  const hold = freePlanGithubHold(account);
  if (!hold) return null;
  const toPlans = () => document.getElementById("cloud-plan")?.scrollIntoView({ block: "start" });
  return (
    <CloudFreeGithubHold
      hold={hold}
      purpose="credits"
      plusIncludedMilli={account.catalog?.plans?.plus?.includedMilli}
      actions={cloudFreeCreditsHoldActions(hold, {
        addCard: () => void addCard(),
        cardBusy: busy,
        connectGithub: () => connectGithubForCloud("cloud_dashboard"),
        seePlans: toPlans,
        checkAgain: onChanged,
      })}
    />
  );
}
