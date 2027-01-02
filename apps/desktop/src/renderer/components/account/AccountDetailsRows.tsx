import { useCallback, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { Check, CircleNotch, Copy, SignOut, Trash } from "@phosphor-icons/react";
import type { AdeAccountStatus } from "../../../shared/types/account";
import { BRAND } from "../../../shared/brand";
import { accountProviderCaption, publishAccountStatus } from "../../lib/account";
import { ipcErrorMessage } from "../../lib/format";
import { useStreamerMode } from "../../lib/streamerMode";
import { isWebClientMode } from "../../lib/webClientMode";
import { useGithubAccountApp } from "../../lib/useGithubAccountApp";
import { useCloudAccount } from "../../state/cloudAccountStore";
import { AccountInviteFact } from "../settings/cloudDashboard/CloudInvite";
import { ModernRow, SettingsMoreRow } from "../settings/primitives";
import { settingsRouteFor } from "../settings/settingsManifest";
import { confirmDialog } from "../ui/dialog";
import { Banner } from "../ui/notice";
import { AccountDeleteDialog } from "./AccountDeleteDialog";
import "./accountPage.css";

/**
 * The account's own facts (email, sign-in method, ID, promo code, delete),
 * and signing out of this computer. Two rows of a `SettingsMore` list.
 */
export function AccountDetailsRows({ status }: { status: AdeAccountStatus }) {
  const navigate = useNavigate();
  const streamerMode = useStreamerMode();
  const github = useGithubAccountApp();
  // DAEX Cloud's account (null without access), for the promo code box.
  const cloudAccount = useCloudAccount();
  const [searchParams] = useSearchParams();
  const [signingOut, setSigningOut] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const signOut = useCallback(async () => {
    const api = window.ade?.account;
    if (!api?.signOut) return;
    const confirmed = await confirmDialog({
      title: `Sign out of ${BRAND.NAME}?`,
      message: isWebClientMode()
        ? "Signing out removes this browser's access to your account and its account-connected machines. Your computers and phones stay signed in."
        : "Signing out removes this computer's access to your account and its account-connected machines. Devices paired directly with a code stay connected.",
      confirmLabel: "Sign out",
      destructive: true,
    });
    if (!confirmed) return;
    setSigningOut(true);
    setError(null);
    try {
      publishAccountStatus(await api.signOut());
    } catch (cause) {
      setError(ipcErrorMessage(cause) || `Couldn't sign out of your ${BRAND.NAME} account.`);
    } finally {
      setSigningOut(false);
    }
  }, []);

  const email = streamerMode ? null : status.email?.trim() || null;
  const canDelete = typeof window.ade?.account?.deleteAccount === "function";
  const inviteParam = searchParams.get("invite");
  return (
    <>
      <SettingsMoreRow title="Your account" value={email ?? undefined} entryIds={["account.profile", "account.promo-code"]} anchor="account-profile" startOpen={inviteParam != null}>
        <div className="ade-acct-facts">
          <AccountFact label="Email">{email ?? (streamerMode ? "Hidden by Streamer mode" : "Not shared")}</AccountFact>
          <AccountFact label="Sign-in">{accountProviderCaption(status) ?? "Email code"}</AccountFact>
          {status.userId ? (
            <AccountFact label="Account ID">
              <span className="ade-net-mono">{streamerMode ? "••••••" : status.userId}</span>
              <CopyIdButton value={status.userId} />
            </AccountFact>
          ) : null}
          {github.loaded && !github.connected ? (
            <AccountFact label="GitHub">
              Not connected
              <button type="button" className="ade-modern-btn" data-size="sm" onClick={() => navigate(settingsRouteFor("integrations.github"))}>Connect GitHub</button>
            </AccountFact>
          ) : null}
        </div>
        <AccountInviteFact account={cloudAccount} inviteParam={inviteParam} />
        {canDelete ? (
          <div>
            <button
              type="button"
              className="kit-btn"
              data-tone="crit"
              aria-haspopup="dialog"
              disabled={signingOut}
              onClick={() => setDeleteOpen(true)}
            >
              <Trash size={13} weight="bold" aria-hidden />
              Delete account…
            </button>
          </div>
        ) : null}
      </SettingsMoreRow>
      {deleteOpen && canDelete ? (
        <AccountDeleteDialog key={status.userId ?? status.email} status={status} onClose={() => setDeleteOpen(false)} />
      ) : null}
      <ModernRow
        anchor="account-sign-out"
        title={isWebClientMode() ? "Sign out of this browser" : "Sign out of this computer"}
        hint={isWebClientMode() ? "Your computers and phones stay signed in" : "Your other computers and phones stay signed in"}
        control={(
          <button type="button" className="ade-modern-btn ade-modern-btn-danger" disabled={signingOut} onClick={() => void signOut()}>
            {signingOut ? <CircleNotch size={13} weight="bold" className="animate-spin" aria-hidden /> : <SignOut size={13} weight="bold" aria-hidden />}
            Sign out
          </button>
        )}
      >
        {error ? (
          <Banner layout="inline" model={{ id: "account-sign-out-error", tone: "error", title: error, report: { surface: "account_sign_out" }, dismiss: { onDismiss: () => setError(null) } }} />
        ) : null}
      </ModernRow>
    </>
  );
}

function AccountFact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="ade-acct-fact">
      <span className="ade-acct-fact-label">{label}</span>
      <span className="ade-acct-fact-value">{children}</span>
    </div>
  );
}

function CopyIdButton({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);
  const write = window.ade?.app?.writeClipboardText;
  if (!write) return null;
  const label = copied ? "Copied" : "Copy account ID";
  return (
    <button
      type="button"
      className="kit-icon-btn"
      aria-label={label}
      title={label}
      onClick={() => {
        void write(value).then(() => {
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1_500);
        }).catch(() => {});
      }}
    >
      {copied ? <Check size={13} weight="bold" /> : <Copy size={13} weight="bold" />}
    </button>
  );
}
