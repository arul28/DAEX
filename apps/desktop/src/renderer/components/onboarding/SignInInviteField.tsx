import { useEffect, useRef, useState } from "react";
import { parseCloudCode } from "../../../../../account-directory/src/cloud/inviteCode";
import {
  clearPendingInvite,
  holdPendingInvite,
  pendingInviteCode,
  usePendingInviteCode,
} from "../../lib/pendingInvite";
import { isWebClientMode } from "../../lib/webClientMode";
import { BRAND } from "../../../shared/brand";
import { promoRewardWords, type PromoOffer } from "../../../shared/promoReward";
import { usePromoOffer } from "../../lib/promoOffer";
import { GiftMark, PromoReward } from "../ui/PromoReward";

/** A promo code's reward before sign-in, once its lookup says it can be used (`usePromoOffer`). */
const offerWords = (offer: PromoOffer & { state: "open" }) => promoRewardWords({ credits: offer.credits, buys: offer.buys, beforeSignIn: true });

/** On the page a computer's sign-in opens: the code that computer sent along. Nothing to edit here. */
export function SignInPromoCard({ code }: { code: string }) {
  const offer = usePromoOffer(code);
  if (!offer) return null;
  return (
    <div className="ade-glass-invite">
      {offer.state === "open" ? <PromoReward code={code} words={offerWords(offer)} />
        : offer.state === "unavailable" ? <p className="ade-glass-invite-note">{`Your code ${code} comes along for a new account.`}</p>
          : <p className="ade-glass-invite-note">{`The code ${code} doesn't work any more. You can still sign in.`}</p>}
    </div>
  );
}

export function SignInInviteField() {
  const held = usePendingInviteCode();
  const [text, setText] = useState(() => pendingInviteCode() ?? "");
  const input = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [pasteError, setPasteError] = useState(false);
  const [touched, setTouched] = useState(false);

  // A code that arrives later (an invite link opened while this card shows)
  // fills the box. The clipboard is read only when the person presses Paste.
  useEffect(() => {
    if (held) {
      setText((value) => parseCloudCode(value)?.code === held ? value : held);
      setPasteError(false);
    }
  }, [held]);

  // Only an empty field can collapse. A link arriving in the background
  // reveals the code without taking focus away from Clerk.
  const hasInvite = Boolean(held || text);
  const expanded = open || hasInvite;
  const code = parseCloudCode(text);
  const offer = usePromoOffer(code?.kind === "promo" ? code.code : null);
  const invalid = touched && text.trim().length > 0 && !code;

  function edit(next: string) {
    setOpen(true);
    setPasteError(false);
    setText(next);
    if (!holdPendingInvite(next)) clearPendingInvite();
  }

  async function paste() {
    const field = input.current;
    if (!field) return;
    let pasted: string | null = null;
    try {
      const read = !isWebClientMode() && window.ade?.app?.readClipboardText;
      pasted = parseCloudCode(await (read ? read() : navigator.clipboard.readText()))?.code ?? null;
    } catch {
      // A browser may deny clipboard access. Manual paste still works.
    }
    // A permission prompt can outlive the field or a newer edit.
    if (input.current !== field || field.value !== text || pendingInviteCode() !== held) return;
    if (pasted) edit(pasted);
    else setPasteError(true);
    field.focus();
  }

  if (code?.kind === "promo" && offer?.state === "open") {
    return (
      <div className="ade-glass-invite" data-testid="sign-in-invite">
        <PromoReward code={code.code} words={offerWords(offer)} onRemove={() => edit("")} />
      </div>
    );
  }
  // Only the server knows a promo code: no tick while it is asked, or when it says no.
  const ticked = code !== null && (code.kind === "invite" || offer?.state === "unavailable");

  return (
    <div className="ade-glass-invite" data-testid="sign-in-invite">
      {hasInvite ? (
        <label className="ade-glass-invite-label" htmlFor="ade-sign-in-invite">
          <GiftMark />
          {code?.kind === "invite" ? "You were invited" : "Promo or invite code"}
        </label>
      ) : (
        <button
          type="button"
          className="ade-glass-invite-label"
          aria-expanded={expanded}
          aria-controls="ade-sign-in-invite-panel"
          onClick={() => {
            setOpen(!open);
            setPasteError(false);
            setTouched(false);
          }}
        >
          <GiftMark />
          Have a promo or invite code?
          <svg className="ade-glass-invite-caret" width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
            <path d="m2 4 4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
      )}
      <div id="ade-sign-in-invite-panel" hidden={!expanded}>
        {expanded ? (
          <div className="ade-glass-invite-body">
            <div className="ade-glass-invite-row">
              <input
                ref={input}
                id="ade-sign-in-invite"
                className="ade-clerk-input ade-glass-invite-input"
                value={text}
                placeholder="Promo code or invite link"
                aria-label="Promo code, or invite link or code"
                aria-describedby="ade-sign-in-invite-note"
                spellCheck={false}
                autoComplete="off"
                autoFocus={open}
                aria-invalid={invalid || undefined}
                onChange={(event) => edit(event.target.value)}
                onBlur={() => setTouched(true)}
              />
              {ticked ? (
                <svg className="ade-glass-invite-ok" width="18" height="18" viewBox="0 0 18 18" role="img" aria-label="Code added">
                  <circle cx="9" cy="9" r="8" fill="currentColor" />
                  <path d="m5 9 2.5 2.5L13 6" fill="none" stroke="var(--color-bg)" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              ) : code ? null : (
                <button type="button" className="ade-glass-invite-paste" onClick={() => void paste()}>
                  Paste
                </button>
              )}
            </div>
            <p id="ade-sign-in-invite-note" className="ade-glass-invite-note" role={invalid || pasteError ? "alert" : undefined}>
              {pasteError
                ? "Couldn't paste a code. Type it, or paste the invite link yourself."
                : invalid
                  ? "That isn't a promo code or an invite. Codes are 4 to 24 letters and numbers."
                  : code?.kind === "invite"
                    ? `You and your friend both get free ${BRAND.CLOUD_NAME} credits once your first chat runs there.`
                    : code && !offer
                      ? "Checking your code…"
                    : offer?.state === "closed"
                      ? `${BRAND.NAME} doesn't know that code, or it has ended. You can still sign in without it.`
                    : code
                      ? `${BRAND.NAME} checks this code when you sign in. Its credits arrive when you first use ${BRAND.CLOUD_NAME}, and they never expire.`
                      : `A promo code or a friend's invite adds free ${BRAND.CLOUD_NAME} credits that never expire.`}
            </p>
          </div>
        ) : null}
      </div>
    </div>
  );
}
