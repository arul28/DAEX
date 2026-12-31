import { BRAND } from "../../../shared/brand";
import { formatCloudFreeGithubDay } from "../../../shared/adeCloud";
import { memo, type CSSProperties } from "react";
import { Gift, GithubLogo, PauseCircle } from "@phosphor-icons/react";
import { isCssZoomedBrowserSurface } from "../../lib/webClientMode";
import { connectGithubForCloud } from "../../lib/githubConnect";
import { useCloudAccount } from "../../state/cloudAccountStore";
import { useSponsoredAdBlocker } from "../../state/sponsoredAdBlocker";
import { askAdeFreeModelsUnlock } from "../shared/ModelPicker/AdeFreeModelsUnlockDialog";
import "./providerSignInSlot.css";

/**
 * One calm line on the prompt box of an ADE Free Models chat when the account
 * server says they don't run normally for this account
 * (`CloudFreeModelsState`):
 * - `locked`: the GitHub rule holds them (`no_github`, `too_new`, `used`, or
 *   `checking`): "Unlock" opens the unlock sheet with GitHub / switch / card.
 *   The next request is refused with the same reason (`adeFreeModelsRefusal.ts`);
 *   the chat itself is kept.
 * - `throttle` `slowed` / `paused` (`no_cards`): a long stretch of work with
 *   no ad asked for. Ads pay for these models; a message sent with the chat on
 *   screen asks for one. Paused reads stronger (the server refuses until then).
 * Account level, so no pin: the state is the account's on every machine. The
 * strip is the sign-in strip's tab (`providerSignInSlot.css`), so the box
 * doesn't move when it comes and goes.
 */

/** Why: ads pay for these models, and none was asked for during a long stretch of work. */
const THROTTLE_WHY = `no ad was asked for during a long stretch of work, and ads pay for ${BRAND.NAME} Free Models.`;

type Note = {
  kind: "locked" | "checking" | "paused" | "slowed" | "network";
  long: string;
  short: string;
  buttonLabel?: string;
};

export const AdeFreeModelsComposerNote = memo(function AdeFreeModelsComposerNote({ active, hasSession = true }: {
  /** The pane's chat runs on an ADE Free Model and is on screen. */
  active: boolean;
  /** False on a sessionless draft (where `SponsoredReplySlot` renders no replacement card). */
  hasSession?: boolean;
}) {
  const account = useCloudAccount(active);
  const freeModels = account?.freeModels ?? null;
  const adBlocker = useSponsoredAdBlocker();
  if (!active || !freeModels) return null;
  const hasYoungGithub = Boolean(account?.freePlan?.github?.githubLogin?.trim() && account?.freePlan?.github?.oldEnoughAt != null);
  // On Web when the inline ad-blocker recovery card (or its calm confirmation) is rendered for this chat, avoid stacking a redundant no_cards throttle strip.
  const adBlockerCardActive = hasSession && (adBlocker.detected || Boolean(adBlocker.recoveredNote)) && isCssZoomedBrowserSurface();
  let note: Note | null = null;
  if (freeModels.locked) {
    const lock = freeModels.locked;
    const atLogin = lock.githubLogin?.trim() ? `@${lock.githubLogin.trim().replace(/^@/, "")}` : null;
    if (lock.reason === "checking") {
      note = {
        kind: "checking",
        long: `Checking your GitHub account… ${BRAND.NAME} Free Models unlock once that's done.`,
        short: "Checking your GitHub account…",
      };
    } else if (lock.reason === "no_github") {
      note = {
        kind: "locked",
        long: lock.canUnlockWithCard
          ? `Connect a GitHub account (30+ days old) or add a card (no charge) to unlock ${BRAND.NAME} Free Models.`
          : `Connect a GitHub account (30+ days old) to unlock ${BRAND.NAME} Free Models.`,
        short: lock.canUnlockWithCard ? "Connect GitHub or add a card to unlock." : "Connect GitHub to unlock.",
        buttonLabel: "Unlock",
      };
    } else if (lock.reason === "used") {
      const who = atLogin ? `GitHub ${atLogin}` : "This GitHub account";
      note = {
        kind: "locked",
        long: `${who} is already used on another ${BRAND.NAME} account. Switch GitHub accounts or add a card (no charge) to unlock ${BRAND.NAME} Free Models.`,
        short: `${who} is already used on another account.`,
        buttonLabel: "Unlock",
      };
    } else {
      const who = atLogin ? `GitHub ${atLogin}` : "Your GitHub account";
      const when = lock.oldEnoughAt != null ? ` on ${formatCloudFreeGithubDay(lock.oldEnoughAt)}` : " at 30 days";
      note = {
        kind: "locked",
        long: `${who} is under 30 days old (${BRAND.NAME} Free Models unlock${when}). Switch GitHub accounts or add a card (no charge) to unlock now.`,
        short: `${who} is under 30 days old.`,
        buttonLabel: "Unlock",
      };
    }
  } else if (freeModels.hold && !adBlockerCardActive) {
    if (freeModels.hold.reason === "network") {
      note = {
        kind: "network",
        long: freeModels.hold.sentence,
        short: hasYoungGithub ? "This network's free limit is reached. Switch GitHub." : "This network's free limit is reached. Connect GitHub.",
        buttonLabel: hasYoungGithub ? "Switch GitHub account" : "Connect GitHub",
      };
    } else if (freeModels.hold.reason === "no_ads") {
      note = {
        kind: "paused",
        long: freeModels.hold.sentence,
        short: `${BRAND.NAME} Free Models are paused on this connection.`,
      };
    } else {
      note = {
        kind: "slowed",
        long: freeModels.hold.sentence,
        short: `${BRAND.NAME} Free Models are slowed while ads aren't loading.`,
      };
    }
  } else if (freeModels.throttle === "paused" && !adBlockerCardActive) {
    note = { kind: "paused", long: `Paused: ${THROTTLE_WHY} Send a message with this chat on screen: the ad it asks for brings them back.`, short: "Paused. Send with this chat on screen to bring them back." };
  } else if (freeModels.throttle === "slowed" && freeModels.throttleReason !== "background" && !adBlockerCardActive) {
    note = { kind: "slowed", long: `Slowed: ${THROTTLE_WHY} Keep this chat on screen; after this reply, your next message brings back full speed.`, short: "Slowed. Keep this chat on screen." };
  }
  if (!note) return null;
  // Theme status tokens: warn when the next request is refused, accent when informational/slowed.
  const strong = note.kind === "paused" || note.kind === "locked" || note.kind === "network";
  const Icon = note.kind === "locked" || note.kind === "checking" || note.kind === "network"
    ? GithubLogo
    : note.kind === "paused"
      ? PauseCircle
      : Gift;
  return (
    <div
      className="ade-psi-strip"
      role="status"
      data-testid="ade-free-models-composer-note"
      data-kind={note.kind}
      style={{ "--psi-accent": strong ? "var(--kit-warn)" : "var(--color-accent)" } as CSSProperties}
    >
      <span className="ade-psi-logo" aria-hidden>
        <Icon size={13} weight={strong ? "fill" : "duotone"} style={{ color: strong ? "var(--kit-warn)" : "var(--color-accent)" }} />
      </span>
      <span className="ade-psi-text ade-psi-long">
        <span className="ade-psi-lead" title={note.long}>{note.long}</span>
      </span>
      <span className="ade-psi-text ade-psi-short">
        <span className="ade-psi-lead" title={note.long}>{note.short}</span>
      </span>
      {note.kind === "locked" ? (
        <button type="button" className="kit-btn ade-psi-button" data-size="sm" onClick={() => void askAdeFreeModelsUnlock()}>
          {note.buttonLabel ?? "Unlock"}
        </button>
      ) : note.kind === "network" ? (
        <button type="button" className="kit-btn ade-psi-button" data-size="sm" onClick={() => connectGithubForCloud("free_models", { waitingToast: true, ...(hasYoungGithub ? { pickAccount: true } : {}) })}>
          {note.buttonLabel ?? "Connect GitHub"}
        </button>
      ) : null}
    </div>
  );
});
