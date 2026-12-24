import { useCallback, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { Check, CircleNotch, Copy, DotsThree, SignOut, Trash } from "@phosphor-icons/react";
import type { AdeAccountStatus } from "../../../shared/types/account";
import { BRAND } from "../../../shared/brand";
import { accountProviderCaption, publishAccountStatus } from "../../lib/account";
import { ipcErrorMessage } from "../../lib/format";
import { useStreamerMode } from "../../lib/streamerMode";
import { isWebClientMode } from "../../lib/webClientMode";
import { useGithubAccountApp } from "../../lib/useGithubAccountApp";
import { useCloudAccount } from "../../state/cloudAccountStore";
import { showToast } from "../app/toast/toastStore";
import { AccountInviteFact } from "../settings/cloudDashboard/CloudInvite";
import { ModernRow, SettingsMoreRow } from "../settings/primitives";
import { settingsRouteFor } from "../settings/settingsManifest";
import { ContextMenu, type ContextMenuState } from "../ui/ContextMenu";
import { confirmDialog, promptDialog } from "../ui/dialog";
import { Banner } from "../ui/notice";
import "./accountPage.css";

type AccountBridge = {
  signOut: () => Promise<AdeAccountStatus>;
  deleteAccount: () => Promise<AdeAccountStatus>;
};

function accountBridge(): Partial<AccountBridge> | undefined {
  return (window.ade as typeof window.ade & { account?: Partial<AccountBridge> }).account;
}

/**
 * "Delete account": asks for the word "delete", saying what goes and what
 * stays. Resolves true once it was typed.
 */
async function confirmAccountDeletion(): Promise<boolean> {
  const answer = await promptDialog({
    title: `Delete your ${BRAND.NAME} account?`,
    message: (
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        <span>This deletes your account for good. It cannot be undone. These go with it:</span>
        <ul style={{ margin: 0, paddingLeft: 18, display: "flex", flexDirection: "column", gap: 2 }}>
          <li>Your {BRAND.CLOUD_NAME} computers and the work saved on them</li>
          <li>Your saved chats</li>
          <li>Your Passwords &amp; Secrets vault</li>
          <li>Your project list</li>
        </ul>
        <span>Local projects on this computer stay here. Type <strong>delete</strong> to confirm.</span>
      </div>
    ),
    placeholder: "delete",
    confirmLabel: "Delete account",
    tone: "error",
    validate: (value) => (value.trim().toLowerCase() === "delete" ? null : "Type delete to confirm."),
  });
  return answer !== null && answer.trim().toLowerCase() === "delete";
}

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
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // "Delete account" sits in a menu, out of the way.
  const [menu, setMenu] = useState<ContextMenuState>(null);
  const menuButton = useRef<HTMLButtonElement>(null);

  const signOut = useCallback(async () => {
    const api = accountBridge();
    if (!api?.signOut) return;
    const confirmed = await confirmDialog({
      title: `Sign out of ${BRAND.NAME}?`,
      message: "Signing out removes this computer's access to your account and its account-connected machines. Devices paired directly with a code stay connected.",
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

  const deleteAccount = useCallback(async () => {
    const api = accountBridge();
    if (!api?.deleteAccount || !(await confirmAccountDeletion())) return;
    setDeleting(true);
    try {
      publishAccountStatus(await api.deleteAccount());
      showToast({
        tone: "success",
        title: `Your ${BRAND.NAME} account is deleted`,
        message: "You are signed out. Local projects on this computer stay here.",
      });
    } catch (cause) {
      showToast({
        tone: "error",
        title: "Your account was not deleted",
        message: ipcErrorMessage(cause) || "Try again.",
        report: { surface: "account_delete", code: "account_delete_failed" },
      });
    } finally {
      setDeleting(false);
    }
  }, []);

  const email = streamerMode ? null : status.email?.trim() || null;
  const canDelete = typeof accountBridge()?.deleteAccount === "function";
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
              ref={menuButton}
              type="button"
              className="ade-modern-btn"
              data-variant="ghost"
              aria-haspopup="menu"
              aria-expanded={menu != null}
              disabled={deleting}
              onClick={() => {
                const rect = menuButton.current?.getBoundingClientRect();
                setMenu(rect ? { x: rect.left, y: rect.bottom + 4 } : null);
              }}
            >
              {deleting ? <CircleNotch size={13} weight="bold" className="animate-spin" aria-hidden /> : <DotsThree size={14} weight="bold" aria-hidden />}
              {deleting ? "Deleting…" : "Delete account"}
            </button>
            <ContextMenu
              menu={menu}
              onClose={() => setMenu(null)}
              label="Account options"
              portal
              entries={[{ kind: "item", key: "delete-account", label: "Delete account…", icon: Trash, danger: true, onSelect: () => void deleteAccount() }]}
            />
          </div>
        ) : null}
      </SettingsMoreRow>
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
