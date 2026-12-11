import { useEffect, useState } from "react";
import { Check, Gift } from "@phosphor-icons/react";
import { parseCloudInviteCode } from "../../../../../account-directory/src/cloud/inviteCode";
import {
  clearPendingInvite,
  holdPendingInvite,
  inviteCodeFromLinkText,
  pendingInviteCode,
  usePendingInviteCode,
} from "../../lib/pendingInvite";
import { isWebClientMode } from "../../lib/webClientMode";
import { BRAND } from "../../../shared/brand";

/**
 * The sign-in card's invite box (desktop gate and DAEX Web): "Invited by a
 * friend?". It comes filled in from the web app's `?invite=<CODE>`, or
 * (desktop) an invite link on the clipboard, which is what the website's
 * invite page copies when you download. (A `daex://invite` link opened on a
 * signed-out desktop waits for sign-in, then opens Settings › Account's box.)
 * The code is held (`pendingInvite.ts`) and entered for the account right
 * after sign-in (`PendingInviteRedeemer`), so signing up is the only step.
 */
/**
 * Once the person types in the box, the clipboard never refills it (a deleted
 * invite stays deleted). Kept for the whole session: the card hides and shows
 * the box (another device's prompt, the browser sign-in round trip).
 */
let editedThisSession = false;

export function SignInInviteField() {
  const held = usePendingInviteCode();
  const [text, setText] = useState(() => pendingInviteCode() ?? "");
  const [touched, setTouched] = useState(false);

  // A code that arrives later (a link opened while this card shows, the clipboard read) fills the box.
  useEffect(() => {
    if (held && parseCloudInviteCode(text) !== held) setText(held);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only a newly held code refills the box.
  }, [held]);

  // Desktop: the website's invite page copies its link when you download or
  // press "Open in DAEX". Read it when the card shows and each time the window
  // comes back to the front, while the box is empty.
  useEffect(() => {
    if (isWebClientMode()) return;
    const readClipboard = window.ade?.app?.readClipboardText;
    if (typeof readClipboard !== "function") return;
    let cancelled = false;
    const check = () => {
      if (editedThisSession || pendingInviteCode()) return;
      void readClipboard().then((value) => {
        if (cancelled || editedThisSession || pendingInviteCode()) return;
        const code = inviteCodeFromLinkText(value);
        if (code) holdPendingInvite(code);
      }).catch(() => undefined);
    };
    check();
    window.addEventListener("focus", check);
    return () => {
      cancelled = true;
      window.removeEventListener("focus", check);
    };
  }, []);

  const code = parseCloudInviteCode(text);
  const invalid = touched && text.trim().length > 0 && !code;
  return (
    <div className="ade-glass-invite" data-testid="sign-in-invite">
      <label className="ade-glass-invite-label" htmlFor="ade-sign-in-invite">
        <Gift size={13} weight="fill" />
        {held ? "You were invited" : "Invited by a friend?"}
        <span className="ade-glass-invite-optional">{held ? "" : "Optional"}</span>
      </label>
      <div className="ade-glass-invite-row">
        <input
          id="ade-sign-in-invite"
          className="ade-clerk-input ade-glass-invite-input"
          value={text}
          placeholder="Invite link or code"
          spellCheck={false}
          autoComplete="off"
          aria-invalid={invalid ? "true" : undefined}
          onChange={(event) => {
            const next = event.target.value;
            editedThisSession = true;
            setText(next);
            // Half-typed is no code: hold one only once the box reads as one.
            if (!holdPendingInvite(next)) clearPendingInvite();
          }}
          onBlur={() => setTouched(true)}
        />
        {code ? <Check size={15} weight="bold" className="ade-glass-invite-ok" aria-label="Invite code added" /> : null}
      </div>
      <p className={invalid ? "ade-glass-invite-note ade-glass-invite-error" : "ade-glass-invite-note"} role={invalid ? "alert" : undefined}>
        {invalid
          ? "That isn't an invite link or code. Codes are 8 letters and numbers."
          : `You and your friend both get free ${BRAND.CLOUD_NAME} credits once your first chat runs there.`}
      </p>
    </div>
  );
}
