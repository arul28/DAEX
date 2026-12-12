import { useState } from "react";
import { Check, Copy, Gift } from "@phosphor-icons/react";
import {
  CLOUD_REFERRAL_ENTER_DAYS,
  CLOUD_REFERRAL_REWARD_MILLI,
  cloudReferralOf,
  formatCloudDate,
  formatCloudHours,
  type CloudAccountState,
  type CloudReferralSummary,
} from "../../../../shared/adeCloud";
import { captureInviteAnalytics } from "../../../lib/invitePill";
import { clearPendingInvite } from "../../../lib/pendingInvite";
import { isAdeAvailable } from "../../../lib/adeAvailability";
import { showToast } from "../../app/toast/toastStore";
import "./cloudDashboard.css";
import { cloudUnitWords } from "../../../../shared/cloudUnitWords";
import { BRAND } from "../../../../shared/brand";

/** The toast for an invite this account just took (the Settings box, or the code held at sign-in). */
export function showInviteAddedToast({ rewarded, referral, rewardMilli, noun, scale }: {
  rewarded: boolean;
  /** The referral after the redeem: a repeat of an invite paid earlier is `rewarded` here, not in `rewarded`. */
  referral: CloudReferralSummary | null | undefined;
  rewardMilli: number | null | undefined;
  noun: "credits";
  scale: number;
}) {
  const reward = formatCloudHours(rewardMilli || CLOUD_REFERRAL_REWARD_MILLI, scale);
  const state = rewarded ? "rewarded" : referral?.referredState;
  if (state === "rewarded") {
    showToast({ tone: "success", title: `You and your friend both got ${reward} free cloud ${noun}`, message: "They never expire." });
  } else if (state === "refused") {
    showToast({ tone: "info", title: "Your invite is added", message: `It can't give ${noun} on this account.` });
  } else {
    showToast({ tone: "success", title: "Your invite is added", message: `You and your friend both get ${reward} free cloud ${noun} when your first chat runs on ${BRAND.CLOUD_NAME}.` });
  }
}

/** What an account that already has an invite says about it, by its state. */
function referredStateLine(referral: CloudReferralSummary, reward: string, noun: string): string {
  if (referral.referredState === "rewarded") return `Your invite is added, and you both got ${reward} free cloud ${noun}.`;
  if (referral.referredState === "refused") return `This account has an invite, but it can't give ${noun} on this account.`;
  return `Your invite is added. You both get ${reward} free cloud ${noun} when your first chat runs on ${BRAND.CLOUD_NAME}.`;
}

/**
 * "Paste an invite link or code": the friend's side of an invite. Used on the
 * dashboard's invite card and in Settings › Account (for 30 days after the
 * account was made). Account level, so no pin; the server checks every rule.
 */
export function InviteCodeBox({
  initialCode = "",
  onDone,
  noun = "credits",
  scale = 1,
}: {
  /** Read once: give the box a `key` of the code so a new link fills it again. */
  initialCode?: string;
  onDone?: (referral: CloudReferralSummary | null) => void;
  /** What the reward is called (`cloudUnitWords`). */
  noun?: "credits";
  /** Shown credits in one Medium-hour unit (`CloudUnitWords.scale`). */
  scale?: number;
}) {
  const [code, setCode] = useState(initialCode);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const redeem = window.ade?.cloud?.redeemInvite;
  // A surface without the call (a stand-in member is truthy): no box.
  if (!isAdeAvailable(redeem)) return null;
  const submit = async () => {
    const value = code.trim();
    if (!value || busy) return;
    setBusy(true);
    setError(null);
    try {
      const outcome = await redeem(value);
      if (outcome.ok) {
        // A code held for after sign-in is spent: `PendingInviteRedeemer` must not try it again.
        clearPendingInvite();
        captureInviteAnalytics({ action: "invite_code_entered", outcome: "accepted" });
        showInviteAddedToast({ rewarded: outcome.rewarded, referral: outcome.referral, rewardMilli: outcome.referral?.rewardMilli, noun, scale });
        onDone?.(outcome.referral);
      } else {
        captureInviteAnalytics({ action: "invite_code_entered", outcome: `refused_${outcome.reason}` });
        setError(outcome.message);
      }
    } catch {
      captureInviteAnalytics({ action: "invite_code_entered", outcome: "refused_unavailable" });
      setError(`${BRAND.NAME} couldn't check that code. Try again in a moment.`);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="adecd-invite-enter"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <input
        className="kit-input"
        value={code}
        onChange={(event) => setCode(event.target.value)}
        placeholder="Paste an invite link or code"
        aria-label="Invite link or code"
        aria-invalid={error ? "true" : undefined}
        spellCheck={false}
        autoComplete="off"
      />
      <button type="submit" className="kit-btn" data-size="sm" disabled={busy || !code.trim()}>
        {busy ? "Checking…" : "Add invite"}
      </button>
      {error ? <span className="adecd-invite-error" role="alert">{error}</span> : null}
    </form>
  );
}

/**
 * The invite's content: the person's own link to share, how many friends
 * joined and the credits from invites, and (while they may) a box to enter
 * someone else's invite. The dashboard's card and the invite window
 * (`InviteFriendsDialogHost`) both show it.
 */
export function CloudInviteBody({
  account,
  referral,
  onChanged,
  copiedFrom,
}: {
  account: CloudAccountState;
  referral: CloudReferralSummary;
  onChanged: () => void;
  /** Where Copy link was pressed, for the invite funnel. */
  copiedFrom: string;
}) {
  const [copied, setCopied] = useState(false);
  const { noun, Noun, scale } = cloudUnitWords(account);
  const reward = formatCloudHours(referral.rewardMilli, scale);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(referral.link);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
      captureInviteAnalytics({ action: "invite_link_copied", outcome: copiedFrom });
    } catch {
      showToast({ tone: "error", title: "Couldn't copy the link", message: referral.link });
    }
  };
  return (
    <div className="kit-card-body adecd-invite-body">
      <div className="adecd-invite-main">
        <p className="adecd-lead">
          {referral.rewardsLeft > 0
            ? `Send this link to a friend. When their first chat runs on ${BRAND.CLOUD_NAME}, you both get ${reward} free ${noun}. They never expire, and they're used after your plan's ${noun}.`
            : `You've used all ${referral.rewardLimit} invite rewards. Friends can still join with your link, but it won't add ${noun} any more.`}
        </p>
        <div className="adecd-invite-link">
          <span className="kit-num" title={referral.link}>{referral.link}</span>
          <button type="button" className="kit-btn kit-btn-primary adecd-brandbtn" data-size="sm" onClick={() => void copy()}>
            {copied ? <><Check size={12} weight="bold" />Copied</> : <><Copy size={12} />Copy link</>}
          </button>
        </div>
      </div>
      <dl className="adecd-invite-stats">
        <div className="kit-panel"><dt>Friends joined</dt><dd className="kit-num" data-face="ui">{referral.friendsJoined}</dd></div>
        <div className="kit-panel"><dt>{Noun} from invites</dt><dd className="kit-num" data-face="ui">{formatCloudHours(referral.hoursEarnedMilli, scale)}</dd></div>
        <div className="kit-panel"><dt>Invites left</dt><dd className="kit-num" data-face="ui">{referral.rewardsLeft} of {referral.rewardLimit}</dd></div>
      </dl>
      {referral.canEnterCode && !referral.hasReferrer ? (
        <div className="adecd-invite-friend">
          <b>Were you invited?</b>
          <small>{referral.enterCodeUntil ? `Add the link or code by ${formatCloudDate(referral.enterCodeUntil)}.` : "Add the link or code."}</small>
          <InviteCodeBox onDone={onChanged} noun={noun} scale={scale} />
        </div>
      ) : referral.hasReferrer ? (
        <p className="adecd-invite-note">{referredStateLine(referral, reward, noun)}</p>
      ) : null}
    </div>
  );
}

/** The dashboard's invite card (`#cloud-invite`). */
export function CloudInviteCard({ account, onChanged }: { account: CloudAccountState; onChanged: () => void }) {
  const referral = cloudReferralOf(account);
  const { noun } = cloudUnitWords(account);
  if (!referral) return null;
  return (
    <section id="cloud-invite" className="kit-card adecd-card adecd-invite" aria-label="Invite friends">
      <header className="kit-card-head">
        <Gift size={14} />
        Invite friends, get free cloud {noun}
      </header>
      <CloudInviteBody account={account} referral={referral} onChanged={onChanged} copiedFrom="from_dashboard" />
    </section>
  );
}

/**
 * Settings › Account: "Were you invited?", for 30 days after the account was
 * made and only while DAEX Cloud is on for it. A `daex://invite/<CODE>` link
 * opens here with `?invite=<CODE>` filled in; on an account that can't take
 * one, the link gets a line saying why instead of nothing.
 */
export function AccountInviteFact({ account, inviteParam }: { account: CloudAccountState | null; inviteParam: string | null }) {
  const [done, setDone] = useState(false);
  const referral = cloudReferralOf(account);
  const { noun, scale } = cloudUnitWords(account);
  if (!referral || done) return null;
  const reward = formatCloudHours(referral.rewardMilli, scale);
  const canTake = referral.canEnterCode && !referral.hasReferrer;
  // An invite link opened here on an account that can't take one gets a line saying why, not nothing.
  if (!canTake && !inviteParam) return null;
  return (
    <div className="ade-acct-fact" id="account-invite" data-settings-anchor="account-invite">
      <dt><Gift size={13} weight="bold" />Invite</dt>
      <dd className="adecd-acct-invite">
        <span className="ade-acct-fact-note">
          {canTake
            ? `Were you invited? You both get ${reward} free cloud ${noun}.${referral.enterCodeUntil ? ` Add it by ${formatCloudDate(referral.enterCodeUntil)}.` : ""}`
            : referral.hasReferrer
              ? referredStateLine(referral, reward, noun)
              : `Invites can be added only in the first ${CLOUD_REFERRAL_ENTER_DAYS} days after an account is made, so this one can't be added here.`}
        </span>
        {canTake ? <InviteCodeBox key={inviteParam ?? ""} initialCode={inviteParam ?? ""} onDone={() => setDone(true)} noun={noun} scale={scale} /> : null}
      </dd>
    </div>
  );
}
