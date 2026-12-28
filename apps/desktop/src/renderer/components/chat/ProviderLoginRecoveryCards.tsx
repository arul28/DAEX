/**
 * The sign-in cards above the prompt box that know about ADE Cloud.
 *
 * - Claude Code signs in on the computer running the chat.
 * - `AccountSwitchRecoveryCard`: the first turn after the chat's account
 *   changed failed. The provider may refuse to continue a conversation that
 *   another account started, so the card offers a new thread with the
 *   history, or the old account again.
 */
import { plainErrorText } from "../../lib/plainError";
import { useCallback, useState } from "react";
import { SpinnerGap, X } from "@phosphor-icons/react";
import { CardError, cardEscapeHandler } from "./composerCardParts";
import { ProviderCardFrame } from "./providerCardFrame";
import { ProviderSignInComposer, providerSignInSpec } from "./ProviderSignInCard";
import { BRAND } from "../../../shared/brand";

export { ProviderSignInComposer as ChatSignInCard };

export function AccountSwitchRecoveryCard({
  provider,
  fromLabel,
  toLabel,
  canChangeBack,
  onNewThread,
  onChangeBack,
  onDismiss,
}: {
  provider: string;
  fromLabel: string;
  toLabel: string;
  /** The old account is a saved account of the chat (not ADE Cloud's pick). */
  canChangeBack: boolean;
  onNewThread: () => Promise<string | null>;
  onChangeBack: () => Promise<string | null>;
  onDismiss: () => void;
}) {
  const label = providerSignInSpec(provider)?.label ?? provider;
  const [busy, setBusy] = useState<"new" | "back" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = useCallback(async (which: "new" | "back", action: () => Promise<string | null>) => {
    setBusy(which);
    setError(null);
    const failure = await action().catch((err: unknown) => plainErrorText(err, `${BRAND.NAME} couldn't continue the chat.`));
    setBusy(null);
    if (failure) setError(failure);
  }, []);
  const heading = `${label} did not continue this chat`;
  return (
    <ProviderCardFrame
      brandId={provider}
      heading={heading}
      art={false}
      testId="account-switch-recovery-card"
      onKeyDown={cardEscapeHandler({ responding: busy != null, onDecline: onDismiss })}
      tools={(
        <button type="button" className="ade-icc-close" aria-label="Not now" title="Not now (Esc)" onClick={onDismiss} disabled={busy != null}>
          <X size={13} weight="bold" />
        </button>
      )}
    >
      <div className="ade-sis" data-compact="true" data-card="true">
        <p className="ade-icc-reason">
          The last message failed after the switch from {fromLabel} to {toLabel}. {label} may not continue a
          conversation that another account started. Your message is saved.
        </p>
        <div className="ade-sis-start-row">
          <button
            type="button"
            className="ade-icc-primary ade-icc-primary-brand"
            autoFocus
            disabled={busy != null}
            data-testid="account-switch-new-thread"
            onClick={() => void run("new", onNewThread)}
          >
            {busy === "new" ? <SpinnerGap size={13} weight="bold" className="motion-safe:animate-spin" /> : null}
            Continue in a new chat
          </button>
          {canChangeBack ? (
            <button
              type="button"
              className="ade-icc-link"
              disabled={busy != null}
              data-testid="account-switch-change-back"
              onClick={() => void run("back", onChangeBack)}
            >
              {busy === "back" ? "Changing back…" : `Change back to ${fromLabel}`}
            </button>
          ) : null}
        </div>
      </div>
      {error ? <CardError id="account-switch-error" message={error} /> : null}
    </ProviderCardFrame>
  );
}
