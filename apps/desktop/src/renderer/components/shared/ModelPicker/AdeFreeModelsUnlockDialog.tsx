import { freeModelsSheet } from "./freeModelsSheet";
import { BRAND } from "../../../../shared/brand";
import { useCallback, useEffect, useRef, useState } from "react";
import { CreditCard, GithubLogo, LockSimple } from "@phosphor-icons/react";
import type { CloudFreeModelsState } from "../../../../shared/adeCloud";
import { refreshCloudAccount, refreshCloudAccountNow, useCloudAccount } from "../../../state/cloudAccountStore";
import { CloudFreeGithubHold, freeModelsLockHold, useCloudFreeUnlock } from "../../settings/cloudDashboard/CloudFreeGithubNotice";
import { connectGithubForCloud, restartGithubConnectAsSignIn } from "../../../lib/githubConnect";
import { cancelGithubAccountAppSignIn, useGithubAccountApp } from "../../../lib/useGithubAccountApp";
import { Banner } from "../../ui/notice";
import { Dialog, type DialogAction } from "../../ui/dialog";

/**
 * The one sheet for a locked ADE Free Model (`CloudFreeModelsState.locked`):
 * the account server holds them under the free plan's GitHub rule
 * (`freePlanGithub.ts`) until a GitHub account at least 30 days old is
 * connected, or a card is saved with no charge. The rows stay listed; picking
 * one opens this, never the model.
 *
 * "Connect GitHub" opens GitHub's one-screen Install & Authorize in the
 * browser, and "Add a card (no charge)" opens Stripe's page
 * (`openFreeUnlock`, account level, no pin). Either way the sheet waits in
 * place: it reads the account again when the window comes back to the
 * front, every few seconds for a few minutes, and on "Check again". Once the
 * account reads unlocked it resolves, and the picker goes on to the consent
 * sheet (if the account hasn't said yes) and then picks the model.
 */

/** While a card page is open: one account read this often, for at most this long. "Check again" stays after. */
const WAIT_POLL_MS = 5_000;
const WAIT_POLL_FOR_MS = 3 * 60_000;

function AdeFreeModelsUnlockDialog({ onDone }: { onDone: (state: CloudFreeModelsState | null) => void }) {
  const account = useCloudAccount(true);
  const freeModels = account?.freeModels ?? null;
  const lock = freeModels?.locked ?? null;
  /** Waiting on the card page in the browser. */
  const [waiting, setWaiting] = useState(false);
  /** Waiting on GitHub: the account's sign-in says so, so a failed or cancelled one ends the wait too. */
  const github = useGithubAccountApp();
  const githubWaiting = github.connecting;
  // GitHub's install page shows an account that has the App already its settings, with no way back.
  const installing = github.phase.kind === "waiting" && github.phase.connectMode === "install_and_auth";
  const doneRef = useRef(false);
  const finish = useCallback((state: CloudFreeModelsState | null) => {
    if (doneRef.current) return;
    doneRef.current = true;
    onDone(state);
  }, [onDone]);

  /** Wait until our initial fresh read settles before closing on a cached unlocked state. */
  const [refreshed, setRefreshed] = useState(false);
  const retryRead = useCallback(() => {
    setRefreshed(false);
    void refreshCloudAccountNow()
      .catch(() => null)
      .finally(() => setRefreshed(true));
  }, []);
  // The copy the picker read may be old (a card saved on another device): read it once on open.
  useEffect(() => {
    let cancelled = false;
    void refreshCloudAccountNow()
      .catch(() => null)
      .finally(() => {
        if (!cancelled) setRefreshed(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Unlocked (here, in the browser, on another device, or the GitHub check came through): go on.
  useEffect(() => {
    if (refreshed && freeModels && !freeModels.locked) finish(freeModels);
  }, [finish, freeModels, refreshed]);

  // Waiting on the browser: the window coming back is the likely moment, and a light poll covers the rest.
  useEffect(() => {
    if (!waiting && !githubWaiting && lock?.reason !== "checking") return undefined;
    const onFocus = () => refreshCloudAccount();
    window.addEventListener("focus", onFocus);
    let timer: number | null = null;
    if (waiting || githubWaiting) {
      const startedAt = Date.now();
      timer = window.setInterval(() => {
        if (Date.now() - startedAt > WAIT_POLL_FOR_MS) {
          if (timer != null) window.clearInterval(timer);
          timer = null;
          return;
        }
        if (document.visibilityState === "visible") refreshCloudAccount();
      }, WAIT_POLL_MS);
    }
    return () => {
      window.removeEventListener("focus", onFocus);
      if (timer != null) window.clearInterval(timer);
    };
  }, [githubWaiting, lock?.reason, waiting]);

  const { busy, addCard } = useCloudFreeUnlock({ purpose: "free-models", toast: false });
  const startCard = () => {
    void addCard().then((outcome) => {
      if (outcome === "opened") setWaiting(true);
    });
  };
  // In place: GitHub's page opens, the sheet stays, and the connect's own
  // account read unlocks the models and picks the one asked for.
  const connectGithub = () => connectGithubForCloud("free_models");
  const switchGithub = () => connectGithubForCloud("free_models", { pickAccount: true });

  const hold = lock ? freeModelsLockHold(lock) : null;
  const checking = hold?.reason === "checking";
  const notNow: DialogAction = { label: "Not now", variant: "secondary", onClick: () => finish(null) };
  const checkAgain: DialogAction = { label: "Check again", variant: "secondary", onClick: hold ? refreshCloudAccount : retryRead };
  let actions: DialogAction[];
  if (!hold) {
    actions = refreshed ? [checkAgain, notNow] : [notNow];
  } else if (githubWaiting) {
    // Only once GitHub's page is open: a start still on its way can't be replaced (its answer would land after).
    const opened = github.phase.kind === "waiting";
    actions = [
      ...(installing
        ? [{ label: "Already installed? Sign in instead", variant: "link" as const, onClick: () => void restartGithubConnectAsSignIn() }]
        : []),
      ...(opened
        ? [{
          label: "Open GitHub again",
          variant: "link" as const,
          onClick: () => {
            cancelGithubAccountAppSignIn();
            if (hold.reason === "used" || hold.reason === "too_new") switchGithub();
            else connectGithub();
          },
        }]
        : []),
      checkAgain,
      notNow,
    ];
  } else if (waiting) {
    actions = [
      { label: "Open the card page again", variant: "link", busy, onClick: startCard },
      checkAgain,
      notNow,
    ];
  } else if (checking) {
    actions = [checkAgain, notNow];
  } else {
    // Give GitHub (connect or switch) and payment card equal footing without auto-focusing a GitHub wall.
    const connect = hold.reason === "no_github";
    const canSwitch = hold.reason === "used" || hold.reason === "too_new";
    const both = (connect || canSwitch) && hold.canUnlockWithCard;
    actions = [
      ...(connect
        ? [{ label: "Connect GitHub", variant: both ? "secondary" as const : "primary" as const, icon: <GithubLogo />, onClick: connectGithub }]
        : []),
      ...(canSwitch
        ? [{ label: "Switch GitHub account", variant: both ? "secondary" as const : "primary" as const, icon: <GithubLogo />, onClick: switchGithub }]
        : []),
      ...(hold.canUnlockWithCard
        ? [{ label: "Add a card (no charge)", variant: both ? "secondary" as const : "primary" as const, icon: <CreditCard />, busy, onClick: startCard }]
        : []),
      notNow,
    ];
  }

  return (
    <Dialog
      open
      size="md"
      icon={<LockSimple size={16} weight="duotone" />}
      title={`Unlock ${BRAND.NAME} Free Models`}
      onOpenChange={(open) => {
        if (!open) finish(null);
      }}
      actions={actions}
      testId="ade-free-models-unlock"
    >
      {/* One box whatever the state, so the sheet doesn't jump between them. */}
      <div className="min-h-[76px]" aria-live="polite">
        {!hold ? (
          <Banner
            layout="inline"
            announce={false}
            model={refreshed
              ? { id: "ade-free-models-unlock-unread", tone: "warning", title: "Couldn't check your account right now.", detail: "Check your connection and try again.", report: false }
              : { id: "ade-free-models-unlock-reading", tone: "info", busy: true, title: "Checking your account…", report: false }}
          />
        ) : githubWaiting ? (
          <Banner
            layout="inline"
            announce={false}
            testId="ade-free-models-unlock-waiting"
            model={{
              id: "ade-free-models-unlock-github",
              tone: "info",
              icon: <GithubLogo />,
              busy: true,
              title: "Finish on GitHub",
              detail: installing
                ? `Pick your repositories and authorize ${BRAND.NAME} for GitHub in your browser. This moves on by itself.`
                : "Finish signing in to GitHub in your browser. This moves on by itself.",
              report: false,
            }}
          />
        ) : waiting ? (
          <Banner
            layout="inline"
            announce={false}
            testId="ade-free-models-unlock-waiting"
            model={{
              id: "ade-free-models-unlock-waiting",
              tone: "info",
              icon: <CreditCard />,
              busy: true,
              title: "Waiting for your card…",
              detail: "Save a card on the page that opened in your browser. You won't be charged. This moves on by itself once it's saved.",
              report: false,
            }}
          />
        ) : (
          <CloudFreeGithubHold hold={hold} purpose="free-models" testId="ade-free-models-unlock-reason" />
        )}
      </div>
    </Dialog>
  );
}

/**
 * Opens the sheet; resolves the account's unlocked ADE Free Models state once
 * a card or GitHub unlocked them, or null when the person stopped (Not now,
 * closed, or went to connect GitHub). One sheet at a time.
 */
export const askAdeFreeModelsUnlock = freeModelsSheet<CloudFreeModelsState>(
  "ade-free-models-unlock",
  (onDone) => <AdeFreeModelsUnlockDialog onDone={onDone} />,
);
