import { useRef, useState } from "react";
import { ArrowSquareOut, Chats, Cloud, Devices, LockKey, Trash, UserCircle } from "@phosphor-icons/react";
import { BRAND } from "../../../shared/brand";
import { accountDeleteFailureReason, type AccountDeleteFailureReason } from "../../../shared/codedError";
import { PRIVACY_URL } from "../../../shared/legalLinks";
import { captureError } from "../../../shared/sentry/capture";
import type { AdeAccountStatus } from "../../../shared/types/account";
import { publishAccountStatus } from "../../lib/account";
import { ipcErrorMessage } from "../../lib/format";
import { isImeComposing } from "../../lib/imeComposition";
import { openExternalUrl } from "../../lib/openExternal";
import { useStreamerMode } from "../../lib/streamerMode";
import { isWebClientMode } from "../../lib/webClientMode";
import { showToast } from "../app/toast/toastStore";
import { Dialog } from "../ui/dialog";
import { Banner } from "../ui/notice";

const deletedItems = [
  { icon: Cloud, label: `${BRAND.CLOUD_NAME} computers, drives, and backups` },
  { icon: Chats, label: `Saved chats and ${BRAND.NAME}-hosted private projects` },
  { icon: LockKey, label: "Passwords & Secrets vault, synced logins, and account settings" },
  { icon: Devices, label: "Account profile and sign-in across devices" },
];

async function captureDeletion(outcome: "completed" | "failed", reason?: AccountDeleteFailureReason) {
  await window.ade?.analytics?.capture({
    event: "ade_feature_used",
    properties: {
      feature: "account",
      action: "delete_account",
      source: "renderer_route",
      outcome,
      ...(reason ? { reason } : {}),
    },
  });
}

export function AccountDeleteDialog({ status, onClose }: { status: AdeAccountStatus; onClose: () => void }) {
  const streamerMode = useStreamerMode();
  const identity = streamerMode
    ? "Hidden by Streamer mode"
    : status.email?.trim() || status.name?.trim() || status.userId || `Your ${BRAND.NAME} account`;
  const input = useRef<HTMLInputElement>(null);
  const inFlight = useRef(false);
  const [confirmation, setConfirmation] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const confirmed = confirmation.trim().toLowerCase() === "delete";

  async function submit() {
    if (!confirmed || inFlight.current) return;
    inFlight.current = true;
    setDeleting(true);
    setError(null);
    let nextStatus: AdeAccountStatus;
    try {
      nextStatus = await window.ade.account.deleteAccount(status.userId);
    } catch (cause) {
      inFlight.current = false;
      setDeleting(false);
      setError(ipcErrorMessage(cause) || "Please try again.");
      const reason = accountDeleteFailureReason(cause);
      void captureDeletion("failed", reason).catch(() => undefined);
      if (reason !== "signed_out") {
        const surface = isWebClientMode() ? "web" : "desktop";
        captureError(cause, {
          level: "warning",
          handled: true,
          tags: { surface, feature: "account_delete", reason },
          fingerprint: ["account-delete", surface, reason],
        });
      }
      return;
    }

    // A replacement account must not receive the previous owner's event.
    if (!nextStatus.signedIn) void captureDeletion("completed").catch(() => undefined);
    onClose();
    publishAccountStatus(nextStatus);
    showToast({
      tone: "success",
      title: `Your ${BRAND.NAME} account is deleted`,
      message: nextStatus.signedIn
        ? "Your other account is still signed in. Local projects on this computer stay here."
        : "You are signed out. Local projects on this computer stay here.",
    });
  }

  return (
    <Dialog
      open
      role="alertdialog"
      size="md"
      placement="top"
      tone="error"
      icon={<Trash size={16} weight="bold" />}
      title={`Delete your ${BRAND.NAME} account?`}
      description="This permanently removes the following data. You can’t undo it."
      initialFocusRef={input}
      focusKey={deleting ? "deleting" : "confirm"}
      dismissible={!deleting}
      closeOnScrimClick={!deleting}
      onOpenChange={(open) => { if (!open && !inFlight.current) onClose(); }}
      actions={[
        { label: "Cancel", variant: "secondary", disabled: deleting, onClick: onClose },
        {
          label: deleting ? "Deleting account…" : error ? "Try again" : "Delete account",
          variant: "solid",
          busy: deleting,
          disabled: !confirmed || deleting,
          onClick: () => void submit(),
        },
      ]}
    >
      <div className="ade-acct-delete">
        <div className="kit-panel">
          <div className="ade-acct-delete-identity" data-ph-mask="">
            <UserCircle size={20} aria-hidden />
            <span>Signed-in account</span>
            <strong>{identity}</strong>
          </div>
          <div className="kit-rule" />
          <ul className="ade-acct-delete-items">
            {deletedItems.map(({ icon: Icon, label }) => (
              <li key={label}><Icon size={16} aria-hidden />{label}</li>
            ))}
          </ul>
        </div>
        <div className="ade-acct-delete-note">
          Local project folders on this computer stay here.
          <button
            type="button"
            className="kit-btn kit-btn-ghost"
            data-size="xs"
            onClick={() => openExternalUrl(`${PRIVACY_URL}#retention`)}
          >
            Data retention <ArrowSquareOut size={12} aria-hidden />
          </button>
        </div>
        {error ? (
          <Banner
            layout="inline"
            model={{
              id: "account-delete-error",
              tone: "error",
              title: "Couldn’t delete your account",
              detail: <span data-ph-mask="">{error}</span>,
              report: { surface: "account_delete", code: "account_delete_failed" },
            }}
          />
        ) : null}
        <label className="ade-acct-delete-confirm">
          <span>Type <strong>delete</strong> to confirm</span>
          <input
            ref={input}
            className="ade-dialog-input"
            data-ph-mask=""
            value={confirmation}
            disabled={deleting}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            onChange={(event) => setConfirmation(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || isImeComposing(event)) return;
              event.preventDefault();
              if (!event.repeat) void submit();
            }}
          />
        </label>
      </div>
    </Dialog>
  );
}
