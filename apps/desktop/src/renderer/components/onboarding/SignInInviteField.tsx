import { useEffect, useRef, useState } from "react";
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
 * Once the person types in the box, the clipboard never refills it (a deleted
 * invite stays deleted). Kept for the whole session across card remounts.
 */
let editedThisSession = false;

// Keep the three tiny invite marks local. Importing additional icons here
// pulls shared workspace icon chunks into the signed-out web entry.
function InviteGift() {
  return (
    <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
      <rect x="2" y="7" width="16" height="4" rx="1" />
      <path d="M3.5 11v5.5a1 1 0 0 0 1 1h11a1 1 0 0 0 1-1V11M10 7v10M10 7C9 1 4 1 4 4.5Q4 7 10 7C11 1 16 1 16 4.5Q16 7 10 7Z" />
    </svg>
  );
}

export function SignInInviteField() {
  const held = usePendingInviteCode();
  const [text, setText] = useState(() => pendingInviteCode() ?? "");
  const input = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [pasteError, setPasteError] = useState(false);
  const [touched, setTouched] = useState(false);

  // A code that arrives later (a link opened while this card shows, the clipboard read) fills the box.
  useEffect(() => {
    if (held) {
      setText((value) => parseCloudInviteCode(value) === held ? value : held);
      setPasteError(false);
    }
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

  // Only an empty field can collapse. A link arriving in the background
  // reveals the code without taking focus away from Clerk.
  const hasInvite = Boolean(held || text);
  const expanded = open || hasInvite;
  const code = parseCloudInviteCode(text);
  const invalid = touched && text.trim().length > 0 && !code;

  function edit(next: string) {
    editedThisSession = true;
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
      pasted = parseCloudInviteCode(await (read ? read() : navigator.clipboard.readText()));
    } catch {
      // A browser may deny clipboard access. Manual paste still works.
    }
    // A permission prompt can outlive the field or a newer edit.
    if (input.current !== field || field.value !== text || pendingInviteCode() !== held) return;
    if (pasted) edit(pasted);
    else setPasteError(true);
    field.focus();
  }

  return (
    <div className="ade-glass-invite" data-testid="sign-in-invite">
      {hasInvite ? (
        <label className="ade-glass-invite-label" htmlFor="ade-sign-in-invite">
          <InviteGift />
          {held ? "You were invited" : "Invite code"}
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
          <InviteGift />
          Have an invite code?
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
                placeholder="Invite link or code"
                aria-label="Invite link or code"
                aria-describedby="ade-sign-in-invite-note"
                spellCheck={false}
                autoComplete="off"
                autoFocus={open}
                aria-invalid={invalid || undefined}
                onChange={(event) => edit(event.target.value)}
                onBlur={() => setTouched(true)}
              />
              {code ? (
                <svg className="ade-glass-invite-ok" width="18" height="18" viewBox="0 0 18 18" role="img" aria-label="Invite code added">
                  <circle cx="9" cy="9" r="8" fill="currentColor" />
                  <path d="m5 9 2.5 2.5L13 6" fill="none" stroke="var(--color-bg)" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              ) : (
                <button type="button" className="ade-glass-invite-paste" onClick={() => void paste()}>
                  Paste
                </button>
              )}
            </div>
            <p id="ade-sign-in-invite-note" className="ade-glass-invite-note" role={invalid || pasteError ? "alert" : undefined}>
              {pasteError
                ? "Couldn't paste an invite. Enter the link or code manually."
                : invalid
                  ? "That isn't an invite link or code. Codes are 8 letters and numbers."
                  : `You and your friend both get free ${BRAND.CLOUD_NAME} credits once your first chat runs there.`}
            </p>
          </div>
        ) : null}
      </div>
    </div>
  );
}
