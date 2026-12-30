/**
 * "Add account" for GitHub Copilot: every way in, in one place. The GitHub
 * sign-in leads, a fine-grained token goes on to the shared key sheet, and the
 * sign-in that stays on one computer is folded under "More options".
 */
import { GithubLogo, Key, TerminalWindow } from "@phosphor-icons/react";
import { BRAND } from "../../../../../shared/brand";
import type { CopilotMachineAccountsSnapshot } from "../../../../../shared/types/copilotAccounts";
import { Dialog } from "../../../ui/dialog";
import type { ProviderKeyState } from "../keys/useAccountProviderKeys";
import { providerBrand, providerThemeVars } from "../providerBrand";
import { SignInMethodRows, type SignInMethodRow } from "../SignInMethodRows";

export function AddCopilotAccountDialog({ snapshot, keys, tokenBlocked, deviceWhere, onReuse, onSignIn, onToken, onDevice, onClose }: {
  snapshot: CopilotMachineAccountsSnapshot | null;
  keys: ProviderKeyState | null;
  /** Why a token can't be added from this page. */
  tokenBlocked: string | null;
  /** The computer a device-code sign-in stays on, in a sentence. Null on DAEX Cloud, which is not one computer. */
  deviceWhere: string | null;
  onReuse: () => void;
  onSignIn: () => void;
  onToken: () => void;
  onDevice: () => void;
  onClose: () => void;
}) {
  const reusable = snapshot?.reusableGithubApp ?? null;
  const signInBlocked = !snapshot || snapshot.accountReachable
    ? snapshot?.copilotAppConfigured === false ? "GitHub sign-in isn't available yet. Use a token for now." : null
    : snapshot.error ? `${BRAND.NAME} couldn't reach your account. Try again in a moment.`
      : `Sign in to ${BRAND.NAME} first.`;
  const tokenSaved = keys?.saved?.here === true;
  // The next step may open its own dialog, so this one goes first.
  const pick = (next: () => void) => () => {
    onClose();
    next();
  };

  const rows: SignInMethodRow[] = [
    ...(reusable ? [{
      id: "reuse",
      icon: <GithubLogo size={18} weight="fill" />,
      name: <>Use connected GitHub (<span data-ph-mask="">@{reusable.login}</span>)</>,
      line: `1-click. Already connected to ${BRAND.NAME}, and works on all computers and ${BRAND.CLOUD_NAME}.`,
      onPick: pick(onReuse),
    }] : []),
    {
      id: "github",
      icon: <GithubLogo size={18} weight="fill" />,
      name: "Sign in with GitHub",
      tag: "Recommended",
      line: `1-click sign-in that syncs across all computers and ${BRAND.CLOUD_NAME}. Uses your GitHub Copilot plan.`,
      action: "Sign in",
      blocked: signInBlocked,
      onPick: pick(onSignIn),
    },
    {
      id: "token",
      icon: <Key size={17} />,
      name: "Use a fine-grained token",
      tag: tokenSaved ? "Saved" : null,
      line: tokenSaved
        ? "Manage, test or replace your Copilot token."
        : `GitHub token (Copilot Requests permission only). Uses your GitHub Copilot plan and can sync to all computers and ${BRAND.CLOUD_NAME}.`,
      blocked: tokenBlocked,
      disabled: !keys || keys.loading,
      onPick: pick(onToken),
    },
  ];
  const more: SignInMethodRow[] = deviceWhere ? [{
    id: "device",
    icon: <TerminalWindow size={17} />,
    name: `Sign in on ${deviceWhere} only (device code)`,
    line: <>Runs <code>copilot login</code>. This sign-in doesn't sync to your other computers or {BRAND.CLOUD_NAME}.</>,
    onPick: pick(onDevice),
  }] : [];

  return (
    <Dialog
      open
      onOpenChange={(open) => { if (!open) onClose(); }}
      title="Add a GitHub Copilot account"
      closeLabel="Close add account"
      width={500}
      tone="accent"
      panelStyle={providerThemeVars(providerBrand("copilot"))}
    >
      <div className="ade-sis" style={{ paddingBottom: 16 }}>
        <SignInMethodRows label="Ways to add a GitHub Copilot account" rows={rows} more={more} moreLabel="More options" />
      </div>
    </Dialog>
  );
}
