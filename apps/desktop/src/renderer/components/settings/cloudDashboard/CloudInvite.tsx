import { useId, useRef, useState } from "react";
import { Check, Copy, Gift, X } from "@phosphor-icons/react";
import {
  CLOUD_REFERRAL_REWARD_MILLI,
  cloudPromoNotice,
  cloudReferralOf,
  formatCloudHours,
  type CloudAccountState,
  type CloudPromoUse,
  type CloudReferralSummary,
} from "../../../../shared/adeCloud";
import { refreshCloudAccount } from "../../../state/cloudAccountStore";
import { captureInviteAnalytics } from "../../../lib/invitePill";
import { clearPendingInvite } from "../../../lib/pendingInvite";
import { notePromo } from "../../../lib/promoNotices";
import { promoIsInView, promoToastId, usePromoInView } from "../../../lib/promoInView";
import { isAdeAvailable } from "../../../lib/adeAvailability";
import { GiftMark, PromoCode, PromoReward } from "../../ui/PromoReward";
import { showToast } from "../../app/toast/toastStore";
import "./cloudDashboard.css";
import { cloudUnitWords } from "../../../../shared/cloudUnitWords";
import { BRAND } from "../../../../shared/brand";

/** Says where an account's promo code stands, unless the page in view already does; kept as said either way. */
export function showPromoToast(promo: CloudPromoUse, accountCode: string, scale: number) {
  notePromo(accountCode, promo.code, promo.state);
  if (promoIsInView(promo)) return;
  const id = promoToastId(promo);
  const { title, when } = cloudPromoNotice(promo, formatCloudHours(promo.milli, scale));
  if (promo.state === "refused") showToast({ id, tone: "info", title });
  else showToast({
    id,
    tone: "accent",
    icon: <GiftMark />,
    title,
    ...(when ? { titleTag: <PromoCode code={promo.code} />, message: when } : {}),
  });
}

/** The server gave no answer. */
const CODE_UNCHECKED = "Couldn't check this code. Try again soon.";

/** The toast for a friend's invite this account just took (the code box, or the code held at sign-in). */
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

/** An account's promo code: its reward (waiting for a first DAEX Cloud use, or paid), or one plain line on why it can't pay. */
export function AccountPromo({ promo, scale }: { promo: CloudPromoUse; scale: number }) {
  const ref = usePromoInView<HTMLDivElement>(promo);
  const words = cloudPromoNotice(promo, formatCloudHours(promo.milli, scale));
  return (
    <div ref={ref}>
      {promo.state === "refused"
        ? <p className="adecd-invite-note" data-promo="refused">{words.title}</p>
        : <PromoReward code={promo.code} words={words} />}
    </div>
  );
}

/** Refusals no other code can get past: the link goes, and only the reason stays. */
const CLOSED_FOR_GOOD: ReadonlySet<string> = new Set(["already_referred", "code_used", "too_late", "computer_used"]);

/** Why an account that can't take a code can't, for someone who opened one's link. */
function codeClosedLine(referral: CloudReferralSummary, reward: string, noun: string): string {
  if (referral.hasReferrer) return referredStateLine(referral, reward, noun);
  if (referral.enterCodeUntil == null) return CODE_UNCHECKED;
  return referral.enterCodeUntil > Date.now() ? "This computer already got free credits" : "Codes are for new accounts";
}

/**
 * An account's one code: a quiet "Have a promo code?" that opens a small field
 * for a promo code or a friend's invite (link or code), then the gift it
 * became. Only while the server says the account may add one: most codes arrive
 * by an ad's link, and anyone else has no use for the line. Under the DAEX
 * Cloud page's plan card, in Settings › Account and in the invite window.
 */
export function AccountCode({
  referral,
  linkedCode = "",
  onDone,
  noun = "credits",
  scale = 1,
}: {
  referral: CloudReferralSummary;
  /** A link's code: the field opens with it, or a line says why the account can't take it. Read once: `key` by it. */
  linkedCode?: string;
  /** Read the account again: it took a code, or turned out not to be able to. */
  onDone: () => void;
  /** What the reward is called (`cloudUnitWords`). */
  noun?: "credits";
  /** Shown credits in one Medium-hour unit (`CloudUnitWords.scale`). */
  scale?: number;
}) {
  const [open, setOpen] = useState(linkedCode !== "");
  const [code, setCode] = useState(linkedCode);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Refused for good here: the reason, until the page is left. */
  const [closed, setClosed] = useState<string | null>(null);
  /** The code just taken here; its promo is null for a friend's invite. */
  const [taken, setTaken] = useState<{ promo: CloudPromoUse | null } | null>(null);
  const link = useRef<HTMLButtonElement>(null);
  const errorId = useId();
  const formId = useId();
  const redeem = window.ade?.cloud?.redeemInvite;
  const promo = referral.promo ?? taken?.promo;
  if (promo) {
    return taken || linkedCode || promo.state === "pending"
      ? <div className="ade-code"><AccountPromo promo={promo} scale={scale} /></div>
      : null;
  }
  if (taken) return null;
  if (closed) return <div className="ade-code"><p className="ade-code-error" role="alert">{closed}</p></div>;
  const canAdd = referral.canEnterCode && !referral.hasReferrer && (referral.enterCodeUntil == null || referral.enterCodeUntil > Date.now());
  // A surface without the call (a stand-in member is truthy) can't add one either.
  if (!canAdd || !isAdeAvailable(redeem)) {
    return linkedCode && !canAdd
      ? <div className="ade-code"><p className="adecd-invite-note">{codeClosedLine(referral, formatCloudHours(referral.rewardMilli, scale), noun)}</p></div>
      : null;
  }
  const close = () => {
    setOpen(false);
    setCode("");
    setError(null);
    link.current?.focus();
  };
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
        const after = outcome.referral;
        if (after?.promo) notePromo(after.code, after.promo.code, after.promo.state);
        else showInviteAddedToast({ rewarded: outcome.rewarded, referral: after, rewardMilli: after?.rewardMilli, noun, scale });
        setTaken({ promo: after?.promo ?? null });
        onDone();
      } else {
        captureInviteAnalytics({ action: "invite_code_entered", outcome: `refused_${outcome.reason}` });
        if (CLOSED_FOR_GOOD.has(outcome.reason)) {
          setClosed(outcome.message);
          onDone();
        } else setError(outcome.reason === "unavailable" ? CODE_UNCHECKED : outcome.message);
      }
    } catch {
      captureInviteAnalytics({ action: "invite_code_entered", outcome: "refused_unavailable" });
      setError(CODE_UNCHECKED);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="ade-code">
      <button ref={link} type="button" className="ade-code-link" aria-expanded={open} aria-controls={open ? formId : undefined} onClick={() => (open ? close() : setOpen(true))}>
        <Gift size={14} />
        <span>Have a promo code?</span>
      </button>
      {open ? (
        <form
          id={formId}
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
          onKeyDown={(event) => {
            if (event.key !== "Escape") return;
            // The invite window closes on Escape too: this one closes only the field.
            event.stopPropagation();
            close();
          }}
        >
          <div className="ade-code-row">
            <input
              className="kit-input"
              autoFocus
              value={code}
              onChange={(event) => {
                setCode(event.target.value);
                setError(null);
              }}
              placeholder="SHIPIOS"
              aria-label="Promo code, or invite link or code"
              aria-invalid={error ? "true" : undefined}
              aria-describedby={error ? errorId : undefined}
              spellCheck={false}
              autoComplete="off"
              autoCapitalize="characters"
            />
            <button type="submit" className="kit-btn" disabled={busy || !code.trim()} aria-busy={busy}>Apply</button>
            <button type="button" className="kit-icon-btn" aria-label="Cancel" onClick={close}><X size={13} /></button>
          </div>
          {error ? <p id={errorId} className="ade-code-error" role="alert">{error}</p> : null}
        </form>
      ) : null}
    </div>
  );
}

/**
 * The invite's content: the person's own link to share, how many friends
 * joined and the credits from invites. The dashboard's card and the invite
 * window (`InviteFriendsDialogHost`) both show it; the window also has the
 * account's own code (`AccountCode`), which the dashboard has under its plan card.
 */
export function CloudInviteBody({
  account,
  referral,
  onChanged,
  copiedFrom,
  withCode = false,
}: {
  account: CloudAccountState;
  referral: CloudReferralSummary;
  onChanged: () => void;
  /** Where Copy link was pressed, for the invite funnel. */
  copiedFrom: string;
  withCode?: boolean;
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
      {withCode ? <div className="adecd-invite-promo"><AccountCode referral={referral} onDone={onChanged} noun={noun} scale={scale} /></div> : null}
      {referral.promo?.state === "refused" ? (
        <AccountPromo promo={referral.promo} scale={scale} />
      ) : referral.hasReferrer && !referral.promo ? (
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
 * Settings › Account: the account's code (`AccountCode`). A
 * `daex://invite/<CODE>` link opens here with `?invite=<CODE>` filled in; on an
 * account that can't take one, the link gets a line saying why instead of nothing.
 */
export function AccountInviteFact({ account, inviteParam }: { account: CloudAccountState | null; inviteParam: string | null }) {
  const referral = cloudReferralOf(account);
  const { noun, scale } = cloudUnitWords(account);
  if (!referral) return null;
  return (
    <div id="account-invite" data-settings-anchor="account-invite">
      <AccountCode key={inviteParam ?? ""} referral={referral} linkedCode={inviteParam ?? ""} onDone={refreshCloudAccount} noun={noun} scale={scale} />
    </div>
  );
}
