/**
 * GitHub Copilot accounts for Desktop, Hosted Web, and DAEX Cloud.
 *
 * - Each GitHub account has one switch for new chats on the place the page is
 *   about (a computer, or DAEX Cloud), and that place has one default account.
 *   A switch that goes off leaves the chats that run on the account alone.
 * - A local `copilot login` / `gh auth` still works on its own computer. It is
 *   merged into its GitHub account while that account is on here.
 * - "Add account" holds every way in (`AddCopilotAccountDialog`), with the
 *   fine-grained `Copilot token` in the unified `#4260` scoped key sheet.
 */
import { useRef, useState } from "react";
import { CircleNotch, GithubLogo, Plus, TerminalWindow, WarningCircle } from "@phosphor-icons/react";
import { BRAND } from "../../../../../shared/brand";
import { isThisMachineId } from "../../../../../shared/machineIdentity";
import type { OpenProjectBinding, UsageSnapshot } from "../../../../../shared/types";
import type { CopilotGithubAccountSummary } from "../../../../../shared/types/copilotAccounts";
import { providerKeyEligible } from "../../../../../shared/types/apiCredentials";
import { DAEX_CLOUD_WHERE_KEY } from "../../../../../shared/whereScope";
import { useConnectionPreferences } from "../../../../hooks/useConnectionPreferences";
import { usePrefersReducedMotion } from "../../../../hooks/usePrefersReducedMotion";
import { openExternalUrl } from "../../../../lib/openExternal";
import { confirmDialog } from "../../../ui/dialog";
import { Banner } from "../../../ui/notice/Banner";
import { UsageAccountRow } from "../../../usage/UsageAccountRow";
import { buildAccountRows, poolAccounts } from "../../../usage/usageLimitModel";
import { useUsageSnapshot } from "../../../usage/useUsageSnapshot";
import { useIntegrationScopes } from "../../integrations/useIntegrationScopes";
import { SettingsToggle } from "../../primitives/SettingsControls";
import { ProviderPanel } from "../../providerSectionPrimitives";
import { useSettingsMachineScope } from "../../SettingsMachineScope";
import { CliSignInSheet } from "../CliSignInSheet";
import { SignOutHere } from "../computers/SignOutHere";
import type { ProviderKeyState } from "../keys/useAccountProviderKeys";
import { signInMachineWords } from "../signInSheetParts";
import "../signInMethods.css";
import "./copilotAccounts.css";
import { AddCopilotAccountDialog } from "./AddCopilotAccountDialog";
import {
  ApiKeyAccountCard,
  ApiKeySuggestionCard,
  EnvironmentKeyCard,
  ExtraKeyCards,
  SignInCard,
  useApiKeySheet,
  useKeySuggestion,
} from "./ApiKeyAccountCard";
import { activeCopilotCloudDefault, activeCopilotDefault, type CopilotAccountsFlow } from "./useCopilotAccounts";
import { useHarnessConnections } from "./useHarnessConnections";

/** Live Copilot quota row for the active account. Never triggers a fresh poll. */
function CopilotUsage({ snapshot, login, pin }: { snapshot: UsageSnapshot | null; login: string | null; pin: OpenProjectBinding | null }) {
  const reducedMotion = usePrefersReducedMotion();
  const nowMs = Date.now();
  const key = login?.trim().toLowerCase() ?? null;
  const account = snapshot?.accounts?.find((entry) => entry.provider === "copilot" && !entry.notSignedInHere
    && (!key || !entry.email || entry.email.trim().toLowerCase() === key)) ?? null;
  const windows = (snapshot?.windows ?? []).filter((window) => window.provider === "copilot"
    && (window.accountId ? window.accountId === account?.id : true));
  const row = account || windows.length ? buildAccountRows("copilot", windows, poolAccounts(account ? [account] : []), nowMs)[0] : null;
  return row
    ? <UsageAccountRow row={row} pin={pin} fallbackEmail={login} nowMs={nowMs} reducedMotion={reducedMotion} hideIdentity />
    : <span className="ade-pv-signcard-note">No usage yet</span>;
}

export function CopilotAccounts({
  flow,
  keys,
  mode = "machine",
  onChanged,
}: {
  flow: CopilotAccountsFlow;
  /** The place's Copilot token. */
  keys: ProviderKeyState | null;
  mode?: "machine" | "cloud";
  onChanged?: () => void;
}) {
  const { pin, isThisMachine, machineName, machineId } = useSettingsMachineScope();
  const isCloudView = mode === "cloud";
  const inCloudLane = !isCloudView && keys?.place.kind === "cloud-computer";
  // Every cloud computer shares one switch and one default.
  const onCloud = isCloudView || inCloudLane;
  const where = isCloudView ? BRAND.CLOUD_NAME : signInMachineWords(isThisMachine, machineName);
  const { snapshot: usageSnapshot } = useUsageSnapshot({ pin, readSnapshot: !isCloudView });
  const scopes = useIntegrationScopes({ enabled: Boolean(flow.snapshot?.accountReachable) });
  const [addOpen, setAddOpen] = useState(false);
  const [deviceSheetOpen, setDeviceSheetOpen] = useState(false);

  const keySheet = useApiKeySheet(keys, where, () => {
    void flow.reload(true);
    onChanged?.();
  });
  const suggestion = useKeySuggestion(keys, "copilot", isCloudView ? DAEX_CLOUD_WHERE_KEY : machineId);

  const snap = flow.snapshot;
  const accounts = snap?.accounts ?? [];
  const isOn = (account: CopilotGithubAccountSummary) => onCloud ? account.availableOnCloud : account.availableHere;
  const activeOAuth = onCloud
    ? activeCopilotCloudDefault(accounts, snap?.defaultCloudGithubUserId ?? null)
    : activeCopilotDefault(accounts, snap?.defaultGithubUserId ?? null);
  const usable = accounts.filter((account) => account.state === "active" && isOn(account));

  // The computer picker can briefly supply its local display ID before the account key arrives.
  const placeKey = keys?.place.whereKey;
  const targetKey = onCloud ? DAEX_CLOUD_WHERE_KEY
    : placeKey && !isThisMachineId(placeKey) ? placeKey : isThisMachine ? scopes.thisMachineKey : null;
  const currentTarget = useRef(targetKey);
  currentTarget.current = targetKey;
  const connections = useHarnessConnections({ harness: "copilot", machineKey: targetKey, placeName: where });
  const { loaded, isCurrent } = useConnectionPreferences();
  const { apiDefault, lockedReason } = connections;
  // Even a removed or disabled external default blocks new chats. Keep the native
  // account for login matching, but only mark it in use when it owns new chats.
  const nativeDefault = !apiDefault && (!connections.signedIn || !lockedReason);
  const canSetDefault = !lockedReason && loaded && (onCloud || isThisMachine || !!pin);
  const stillCurrent = () => currentTarget.current === targetKey && isCurrent();
  const chooseGithub = (githubUserId: number) => {
    if (!canSetDefault || !stillCurrent()) return;
    void flow.setDefault(githubUserId, {
      isCloud: onCloud,
      // A new preference, even for the same source, supersedes this click.
      clearApiDefault: apiDefault ? async () => stillCurrent() && connections.clearDefault(apiDefault.source) : undefined,
    });
  };
  const knownMachineKeys = scopes.machines.map((machine) => machine.key);
  const keptSeparate = !onCloud && scopes.machines.some((machine) => machine.key === targetKey && machine.keptSeparate);

  // A local `copilot login` is the same account as its GitHub card, but only while that card is on here:
  // with the card off, new chats still start on the local login, so it has to show.
  const localLogin = !isCloudView ? snap?.localCopilotLogin ?? null : null;
  const localGh = !isCloudView ? snap?.localGhLogin ?? null : null;
  const unmatchedLocal = localLogin && !usable.some((account) => account.login.toLowerCase() === localLogin.toLowerCase())
    ? localLogin
    : null;
  const unmatchedGh = !activeOAuth && !unmatchedLocal && localGh ? localGh : null;

  const keyHere = keys?.saved?.here === true;
  const environmentKey = keys?.environment[0] ?? null;
  const hasListedRows = accounts.length > 0
    || Boolean(snap?.reusableGithubApp || unmatchedLocal || unmatchedGh || keyHere || suggestion.shown || (!isCloudView && !keyHere && environmentKey));
  const localInUse = nativeDefault && !activeOAuth;
  const patInUse = localInUse
    && !unmatchedLocal
    && !unmatchedGh
    && (isCloudView ? keys?.saved?.useForCloudChats === true
      : keyHere ? Boolean(keys?.saved && providerKeyEligible(keys.saved)) : Boolean(environmentKey));

  const confirmDisconnect = async (account: CopilotGithubAccountSummary) => {
    const isReused = account.source === "github_app";
    const ok = await confirmDialog({
      title: `Disconnect @${account.login} from Copilot?`,
      message: isReused
        ? `Copilot stops using @${account.login} on your computers and ${BRAND.CLOUD_NAME}. Your ${BRAND.NAME} for GitHub repo and PR connection stays active.`
        : `Copilot stops using @${account.login} on your computers and ${BRAND.CLOUD_NAME}.`,
      confirmLabel: "Disconnect",
      destructive: true,
    });
    if (ok) await flow.removeAccount(account.githubUserId);
  };

  const accountCard = (account: CopilotGithubAccountSummary) => {
    const on = isOn(account);
    const needsReauth = account.state === "needs_reauth";
    const isDefault = nativeDefault && activeOAuth?.githubUserId === account.githubUserId;
    // "All computers" never reaches a computer that is kept separate, so the switch can't turn this on.
    const separateOff = keptSeparate && !on && account.where.mode !== "only";
    return (
      <SignInCard
        key={account.githubUserId}
        name={`@${account.login}`}
        mask
        icon={<GithubLogo size={15} aria-hidden />}
        inUse={isDefault}
        muted={!on}
        badge={needsReauth ? "Sign-in expired" : isDefault ? (usable.length > 1 ? "Default" : "New chats") : null}
        badgeTone={needsReauth ? "warning" : "accent"}
        tags={(
          <span className="ade-pv-signcard-note">
            {separateOff ? `You keep ${where} separate. To sign in on it only, use Add account, then More options.`
              : needsReauth ? "Reconnect to use it in new chats"
                : !on ? "Off for new chats. Active chats keep running."
                  : account.source === "github_app" ? `Connected to ${BRAND.NAME}` : "Signed in with GitHub"}
          </span>
        )}
        actions={(
          <>
            <span className="ade-cpa-btns">
              {needsReauth ? (
                <button
                  type="button"
                  className="kit-btn"
                  data-size="sm"
                  aria-label={`Reconnect @${account.login}`}
                  disabled={flow.busy !== null || snap?.copilotAppConfigured === false}
                  title={snap?.copilotAppConfigured === false ? "GitHub sign-in isn't available yet." : undefined}
                  onClick={() => void flow.startSignIn()}
                >
                  Reconnect
                </button>
              ) : on && !isDefault ? (
                <button
                  type="button"
                  className="kit-btn"
                  data-size="sm"
                  disabled={flow.busy !== null || !canSetDefault}
                  title={lockedReason ?? undefined}
                  aria-label={`Set @${account.login} as the default for new chats on ${where}`}
                  onClick={() => chooseGithub(account.githubUserId)}
                >
                  {flow.busy === `default:${account.githubUserId}` ? "Switching…" : "Set default"}
                </button>
              ) : null}
              <button
                type="button"
                className="kit-btn kit-btn-ghost"
                data-size="sm"
                aria-label={`Disconnect @${account.login}`}
                disabled={flow.busy !== null}
                onClick={() => void confirmDisconnect(account)}
              >
                {flow.busy === `remove:${account.githubUserId}` ? "Disconnecting…" : "Disconnect"}
              </button>
            </span>
            <span className="ade-cpa-switch">
              <SettingsToggle
                checked={on}
                disabled={flow.busy !== null || !snap?.accountReachable || !targetKey || separateOff}
                label={`Use @${account.login} for new chats on ${where}`}
                onChange={(next) => { if (targetKey) void flow.toggleEnabled(account, targetKey, next, knownMachineKeys); }}
              />
            </span>
          </>
        )}
      >
        {isDefault && !isCloudView ? <CopilotUsage snapshot={usageSnapshot} login={account.login} pin={pin} /> : null}
      </SignInCard>
    );
  };

  return (
    <>
      <ProviderPanel
        title="Accounts"
        bodyStyle={{ gap: 12 }}
        actions={(
          <button
            type="button"
            className="kit-btn"
            data-size="sm"
            aria-haspopup="dialog"
            disabled={flow.busy !== null || flow.signingIn !== null}
            onClick={() => setAddOpen(true)}
          >
            <Plus size={11} weight="bold" /> Add account
          </button>
        )}
      >
        {flow.loading && !snap ? (
          <span className="ade-pv-signcard-note ade-pv-signin-line">
            <CircleNotch size={12} weight="bold" className="animate-spin motion-reduce:animate-none" /> Loading accounts…
          </span>
        ) : null}

        {/* With nothing listed, an error that can be closed would leave an empty box. */}
        {flow.error && !hasListedRows ? (
          <div className="ade-cpa-failed" role="alert">
            <WarningCircle size={15} weight="fill" aria-hidden />
            <span>{flow.error}</span>
            <button
              type="button"
              className="kit-btn"
              data-size="sm"
              disabled={flow.loading}
              onClick={() => {
                void flow.reload(true);
                if (keys?.error) void keys.reload();
              }}
            >
              Try again
            </button>
          </div>
        ) : flow.error ? (
          <Banner
            layout="inline"
            model={{
              id: "copilot-accounts-error",
              tone: "error",
              title: flow.error,
              actions: [{ label: "Try again", variant: "secondary", onClick: () => void flow.reload(true) }],
            }}
          />
        ) : null}

        {flow.signingIn ? (
          <div className="ade-ways-list ade-ways-static" role="status">
            <span className="ade-ways-well" aria-hidden>
              <CircleNotch size={16} weight="bold" className="animate-spin motion-reduce:animate-none" />
            </span>
            <span className="ade-ways-text">
              <span className="ade-ways-name">Waiting for GitHub sign-in…</span>
              <span className="ade-ways-line">Finish approving {BRAND.NAME} for Copilot in your browser.</span>
            </span>
            <span className="ade-ways-acts">
              <button type="button" className="ade-sis-button" onClick={flow.cancelSignIn}>Cancel</button>
              <button
                type="button"
                className="ade-sis-button"
                data-primary="true"
                onClick={() => openExternalUrl(flow.signingIn!.authorizeUrl)}
              >
                Open browser
              </button>
            </span>
          </div>
        ) : null}

        {keys?.error && (!flow.error || hasListedRows || (isCloudView && (keys.cloudReplacementId || keys.personalCloudAccess))) ? (
          <Banner
            layout="inline"
            model={{
              id: "copilot-key-read",
              tone: "warning",
              title: keys.error,
              actions: [isCloudView && (keys.cloudReplacementId || keys.personalCloudAccess)
                ? { label: "Cloud token settings", variant: "secondary", onClick: keySheet.replace }
                : { label: "Try again", variant: "secondary", onClick: () => void keys.reload() }],
            }}
          />
        ) : null}

        <div className="ade-cpa-list">
          {/* One click: the GitHub account that is already connected to DAEX. */}
          {snap?.reusableGithubApp ? (
            <SignInCard
              name={`@${snap.reusableGithubApp.login}`}
              mask
              icon={<GithubLogo size={15} aria-hidden />}
              tags={<span className="ade-pv-signcard-note">Connected to {BRAND.NAME}, not used for Copilot yet</span>}
              actions={(
                <button type="button" className="kit-btn" data-size="sm" disabled={flow.busy !== null} onClick={() => void flow.reuseGithub()}>
                  {flow.busy === "reuse" ? "Adding…" : "Use for Copilot"}
                </button>
              )}
            />
          ) : null}

          {accounts.map(accountCard)}

          {/* A local login. `gh` has no sign-out: git and gh on that computer use it too. */}
          {unmatchedLocal || unmatchedGh ? (
            <SignInCard
              name={`@${unmatchedLocal ?? unmatchedGh}`}
              mask
              icon={<TerminalWindow size={15} aria-hidden />}
              inUse={localInUse}
              badge={localInUse ? "New chats" : null}
              tags={<span className="ade-pv-signcard-note">{unmatchedLocal ? "Copilot CLI" : "GitHub CLI"} sign-in, only on {where}</span>}
              actions={unmatchedLocal ? (
                <SignOutHere
                  provider="copilot"
                  label="GitHub Copilot"
                  onDone={() => {
                    void flow.reload(true);
                    onChanged?.();
                  }}
                />
              ) : null}
            >
              {localInUse ? <CopilotUsage snapshot={usageSnapshot} login={unmatchedLocal ?? unmatchedGh} pin={pin} /> : null}
            </SignInCard>
          ) : null}

          {keys ? (
            <>
              <ApiKeyAccountCard
                keys={keys}
                inUse={patInUse}
                onSelect={null}
                onManage={keySheet.open}
                onReplace={keySheet.replace}
                note={apiDefault ? "An external API key is the default"
                  : activeOAuth || unmatchedLocal || unmatchedGh ? "Used when no GitHub account is on" : "Uses your Copilot plan"}
              />
              {suggestion.shown ? (
                <ApiKeySuggestionCard keys={keys} onDismiss={suggestion.dismiss} placeName={where} onManage={keySheet.open} />
              ) : null}
              {!isCloudView && !keyHere && !keys.loading && environmentKey ? (
                <EnvironmentKeyCard
                  name="Copilot token"
                  envVar={environmentKey.envVar ?? "COPILOT_GITHUB_TOKEN"}
                  tail={environmentKey.maskedTail ?? null}
                  inUse={patInUse}
                />
              ) : null}
              {isCloudView ? null : <ExtraKeyCards keys={keys} placeName={where} onChanged={onChanged} />}
            </>
          ) : null}
        </div>

        {/* Nothing to list. An error above already says why, so it stands alone. */}
        {snap && !flow.error && !flow.signingIn && accounts.length === 0 && !snap.reusableGithubApp && !unmatchedLocal && !unmatchedGh && !keyHere ? (
          <p className="ade-pv-signcard-note">
            {!snap.accountReachable ? `Sign in to ${BRAND.NAME} to add a GitHub account.`
              : `No accounts yet. Add one to use Copilot on ${isCloudView ? "your computers" : where} and ${BRAND.CLOUD_NAME}.`}
          </p>
        ) : null}
      </ProviderPanel>

      {addOpen ? (
        <AddCopilotAccountDialog
          snapshot={snap}
          keys={keys}
          tokenBlocked={inCloudLane && !keyHere ? `Add a token under Accounts on ${BRAND.CLOUD_NAME}. Every cloud computer shares it.`
            : keys?.error ? "Couldn't check for a saved token. Close this and try again." : null}
          deviceWhere={isCloudView ? null : where}
          onReuse={() => void flow.reuseGithub()}
          onSignIn={() => void flow.startSignIn()}
          onToken={keySheet.open}
          onDevice={() => setDeviceSheetOpen(true)}
          onClose={() => setAddOpen(false)}
        />
      ) : null}
      {keySheet.element}
      {deviceSheetOpen ? (
        <CliSignInSheet
          provider="copilot"
          providerLabel="GitHub Copilot"
          pin={pin}
          isThisMachine={isThisMachine}
          machineName={machineName}
          onClose={(signedIn) => {
            setDeviceSheetOpen(false);
            if (signedIn) {
              void flow.reload(true);
              onChanged?.();
            }
          }}
        />
      ) : null}
    </>
  );
}
