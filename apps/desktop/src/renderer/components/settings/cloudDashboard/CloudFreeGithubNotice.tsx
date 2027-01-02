import { useCallback, useState, type CSSProperties } from "react";
import { CreditCard, GithubLogo } from "@phosphor-icons/react";
import {
  CLOUD_CONNECT_GITHUB_TITLE,
  CLOUD_FREE_GITHUB_MIN_AGE_DAYS,
  cloudFreeGithubSentence,
  cloudFreePlanOf,
  formatCloudFreeGithubDay,
  type CloudAccountState,
  type CloudFreeModelsLock,
  type CloudFreePlanGithub,
} from "../../../../shared/adeCloud";
import { ipcErrorMessage } from "../../../lib/format";
import { cloudAccountGeneration, refreshCloudAccount, refreshCloudAccountNow } from "../../../state/cloudAccountStore";
import { showToast } from "../../app/toast/toastStore";
import { Banner, type NoticeAction } from "../../ui/notice";
import { BRAND } from "../../../../shared/brand";
import { connectGithubForCloud } from "../../../lib/githubConnect";
import { useGithubAccountApp } from "../../../lib/useGithubAccountApp";

/** The hero's one short line while the GitHub rules hold the free hours; the plan card's notice says why and what to do. */
export function cloudFreeGithubHeroLine(github: CloudFreePlanGithub): string | null {
  switch (github.state) {
    case "no_github":
      return `${CLOUD_CONNECT_GITHUB_TITLE}.`;
    case "too_new":
      return github.oldEnoughAt != null
        ? `Free credits start ${formatCloudFreeGithubDay(github.oldEnoughAt)}.`
        : `Free credits start when your GitHub account is ${CLOUD_FREE_GITHUB_MIN_AGE_DAYS} days old.`;
    case "used":
      return github.githubLogin?.trim()
        ? `GitHub @${github.githubLogin.trim().replace(/^@/, "")} already has a free plan.`
        : "This GitHub account already has a free plan.";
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
};

/** What the hold keeps: the free plan's credits (Settings, ADE Cloud) or ADE Free Models (the model picker). */
export type CloudFreeGithubHoldPurpose = "credits" | "free-models";

/**
 * The free plan's GitHub hold on its credits, or null when nothing is held
 * (or the account isn't on the free rules). Null too for a refused free plan:
 * connecting GitHub doesn't lift a refusal, so its own banner says why.
 */
export function freePlanGithubHold(account: CloudAccountState | null | undefined): CloudFreeGithubHoldFacts | null {
  if (!account || account.rules !== "free") return null;
  const plan = cloudFreePlanOf(account);
  if (plan.state === "refused") return null;
  const github = plan.github;
  if (!github || github.state === "ok") return null;
  // When the zero-GitHub gate is open on the server, never hold on `no_github`.
  const gateOpen = (account as CloudAccountState & { freeGithubGate?: "on" | "open" }).freeGithubGate === "open";
  if (gateOpen && github.state === "no_github") return null;
  return {
    reason: github.state,
    oldEnoughAt: github.oldEnoughAt,
    githubLogin: github.githubLogin,
    canUnlockWithCard: github.canUnlockWithCard,
    sentence: github.sentence,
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
  const atLogin = hold.githubLogin?.trim() ? `@${hold.githubLogin.trim().replace(/^@/, "")}` : null;
  switch (hold.reason) {
    case "no_github":
      return purpose === "credits"
        ? CLOUD_CONNECT_GITHUB_TITLE
        : hold.canUnlockWithCard
          ? `${BRAND.NAME} Free Models: connect GitHub or add a card`
          : `Connect GitHub to unlock ${BRAND.NAME} Free Models`;
    case "too_new":
      return atLogin ? `GitHub ${atLogin} is under 30 days old` : "Your GitHub account is under 30 days old";
    case "used":
      return atLogin
        ? `GitHub ${atLogin} is already used on another account`
        : purpose === "credits"
          ? "This GitHub account already has a free plan"
          : "This GitHub account is already used on another account";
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
        ? "Connect a GitHub account at least 30 days old or add a card (no charge)."
        : "Connect a GitHub account at least 30 days old.";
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
  return cloudFreeGithubSentence(hold.reason, { oldEnoughAt: hold.oldEnoughAt, plusIncludedMilli: plusIncludedMilli ?? 0, githubLogin: hold.githubLogin }) ?? "";
}

/** A GitHub account already claimed on another DAEX account warns across both credits and Free Models; connecting GitHub, a new account, or a check reads calm. */
export function cloudFreeGithubHoldTone(hold: CloudFreeGithubHoldFacts, _purpose: CloudFreeGithubHoldPurpose): "warning" | "info" {
  return hold.reason === "used" ? "warning" : "info";
}

/** The detail under `CLOUD_CONNECT_GITHUB_TITLE`. */
const NO_GITHUB_DETAIL = "Pick your repos on GitHub once, and your free credits turn on.";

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
  style,
}: {
  hold: CloudFreeGithubHoldFacts;
  purpose: CloudFreeGithubHoldPurpose;
  plusIncludedMilli?: number | null;
  actions?: NoticeAction[];
  busy?: boolean;
  testId?: string;
  style?: CSSProperties;
}) {
  const tone = cloudFreeGithubHoldTone(hold, purpose);
  return (
    <Banner
      layout="inline"
      testId={testId}
      style={style}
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

export type CloudFreeUnlockOutcome = "unlocked" | "opened" | "failed";

/**
 * "Add a card (no charge)": Stripe's page to save a card opens in the browser
 * (`window.ade.cloud.openFreeUnlock`), or a card already on file does it at
 * once. Account level, so no pin. `toast` false leaves the telling to the
 * caller (the unlock sheet waits for the card in place).
 */
export function useCloudFreeUnlock({ purpose, toast = true, onUnlocked }: {
  purpose: CloudFreeGithubHoldPurpose | "limit";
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
    const startGen = cloudAccountGeneration();
    try {
      const result = await open();
      if (cloudAccountGeneration() !== startGen) return "failed";
      if (result?.unlocked) {
        const fresh = await refreshCloudAccountNow().catch(() => null);
        if (cloudAccountGeneration() !== startGen) return "failed";
        if (!fresh) refreshCloudAccount();
        const confirmed = fresh != null
          && (purpose === "credits" ? !freePlanGithubHold(fresh)
            : purpose === "free-models" ? !fresh.freeModels?.locked
              : true);
        if (toast) {
          showToast(confirmed
            ? { tone: "success", title: purpose === "limit" ? "Daily limit raised" : `${what} are on`, message: "The card already on file counts. You weren't charged." }
            : { tone: "info", title: "Card saved", message: "Your card is on file. Check your account hold details to finish unlocking." });
        }
        if (confirmed) onUnlocked?.();
        return "unlocked";
      }
      if (result?.opened) {
        if (toast) showToast({ title: "Save a card in your browser", message: purpose === "limit" ? "You won’t be charged." : `You won't be charged. ${what} start once it's saved.` });
        return "opened";
      }
      return "failed";
    } catch (error) {
      showToast({ tone: "error", title: "Couldn't open the card page", message: ipcErrorMessage(error) || "Try again in a moment." });
      return "failed";
    } finally {
      setBusy(false);
    }
  }, [onUnlocked, purpose, toast, what]);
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
  /** Switches to a different GitHub account (`pickAccount: true`); defaults to `connectGithub` when omitted. */
  switchGithub?: () => void;
  /** A connect is open on GitHub: the button says where to finish, and brings back its Cancel and Sign in instead. */
  connecting?: boolean;
  seePlans: () => void;
  /** Omit the "See plans" button when already rendered inside the Plans section. */
  hideSeePlans?: boolean;
  checkAgain: () => void;
}): NoticeAction[] {
  const actions: NoticeAction[] = [];
  // Connecting GitHub is the step that unlocks the credits; a card is the other way, after it.
  const connect = hold.reason === "no_github";
  if (connect) {
    actions.push({
      label: handlers.connecting ? "Finish on GitHub…" : "Connect GitHub",
      variant: "primary",
      icon: <GithubLogo />,
      onClick: handlers.connectGithub,
    });
  }
  if (hold.canUnlockWithCard) {
    actions.push({ label: "Add a card (no charge)", variant: connect ? "secondary" : "primary", icon: <CreditCard />, busy: handlers.cardBusy, onClick: handlers.addCard });
  }
  if (hold.reason === "too_new" || hold.reason === "used") {
    actions.push({
      label: handlers.connecting ? "Finish on GitHub…" : "Switch GitHub account",
      variant: hold.reason === "used" && !hold.canUnlockWithCard ? "primary" : "secondary",
      icon: <GithubLogo />,
      onClick: handlers.switchGithub ?? handlers.connectGithub,
    });
  }
  if (hold.reason === "used" && !handlers.hideSeePlans) actions.push({ label: "See plans", variant: "secondary", onClick: handlers.seePlans });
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
  const { connecting } = useGithubAccountApp();
  const hold = freePlanGithubHold(account);
  if (!hold) return null;
  const toPlans = () => document.getElementById("cloud-plan")?.scrollIntoView({ block: "start" });
  return (
    <CloudFreeGithubHold
      hold={hold}
      purpose="credits"
      // Clear of the plan cards under it.
      style={{ marginBottom: 12 }}
      plusIncludedMilli={account.catalog?.plans?.plus?.includedMilli}
      actions={cloudFreeCreditsHoldActions(hold, {
        addCard: () => void addCard(),
        cardBusy: busy,
        connectGithub: () => connectGithubForCloud("cloud_dashboard"),
        switchGithub: () => connectGithubForCloud("cloud_dashboard", { pickAccount: true }),
        connecting,
        seePlans: toPlans,
        hideSeePlans: true,
        checkAgain: onChanged,
      })}
    />
  );
}
