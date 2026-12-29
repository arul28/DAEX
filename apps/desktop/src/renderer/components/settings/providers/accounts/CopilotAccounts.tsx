/**
 * GitHub Copilot Accounts box for Desktop, Hosted Web, and DAEX Cloud.
 *
 * - Multi-account GitHub OAuth (`DAEX for Copilot` + 1-click reuse of connected
 *   `DAEX for GitHub` account), with per-account `WhereScope` across all
 *   computers and DAEX Cloud.
 * - Unmatched local `copilot login` / `gh auth` still works locally on this
 *   computer; matching usernames merge seamlessly into their OAuth card.
 * - Secondary Fine-Grained PAT (`Copilot token`, `Copilot Requests` permission
 *   only) via the unified `#4260` scoped key sheet.
 */
import { useState } from "react";
import { ArrowsClockwise, CaretDown, CircleNotch, GithubLogo, Plus, TerminalWindow } from "@phosphor-icons/react";
import { BRAND } from "../../../../../shared/brand";
import type { OpenProjectBinding, UsageSnapshot } from "../../../../../shared/types";
import type { CopilotGithubAccountSummary } from "../../../../../shared/types/copilotAccounts";
import { providerKeyEligible } from "../../../../../shared/types/apiCredentials";
import { usePrefersReducedMotion } from "../../../../hooks/usePrefersReducedMotion";
import { openExternalUrl } from "../../../../lib/openExternal";
import { confirmDialog } from "../../../ui/dialog";
import { Banner } from "../../../ui/notice/Banner";
import { UsageAccountRow } from "../../../usage/UsageAccountRow";
import { buildAccountRows, poolAccounts } from "../../../usage/usageLimitModel";
import { useUsageSnapshot } from "../../../usage/useUsageSnapshot";
import { WhereScopePicker } from "../../integrations/WhereScopePicker";
import { useIntegrationScopes } from "../../integrations/useIntegrationScopes";
import { ProviderPanel } from "../../providerSectionPrimitives";
import { useSettingsMachineScope } from "../../SettingsMachineScope";
import { CliSignInSheet } from "../CliSignInSheet";
import { SignOutHere } from "../computers/SignOutHere";
import type { ProviderKeyState } from "../keys/useAccountProviderKeys";
import { signInMachineWords } from "../signInSheetParts";
import "../signInMethods.css";
import {
  AddApiKeyButton,
  ApiKeyAccountCard,
  ApiKeySuggestionCard,
  EnvironmentKeyCard,
  ExtraKeyCards,
  SignInCard,
  useApiKeySheet,
  useKeySuggestion,
} from "./ApiKeyAccountCard";
import { activeCopilotDefault, type CopilotAccountsFlow } from "./useCopilotAccounts";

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
  /** Null when rendered in Cloud-top mode (Cloud tab renders its own Copilot token panel below). */
  keys: ProviderKeyState | null;
  mode?: "machine" | "cloud";
  onChanged?: () => void;
}) {
  const { pin, isThisMachine, machineName, machineId } = useSettingsMachineScope();
  const isCloudView = mode === "cloud";
  const inCloudLane = keys?.place.kind === "cloud-computer";
  const where = isCloudView ? BRAND.CLOUD_NAME : signInMachineWords(isThisMachine, machineName);
  const { snapshot: usageSnapshot } = useUsageSnapshot({ pin, readSnapshot: !isCloudView });
  const scopes = useIntegrationScopes({ enabled: Boolean(flow.snapshot?.accountReachable) });
  const [moreOpen, setMoreOpen] = useState(false);
  const [deviceSheetOpen, setDeviceSheetOpen] = useState(false);

  const keySheet = useApiKeySheet(keys, where, () => {
    void flow.reload(true);
    onChanged?.();
  });
  const suggestion = useKeySuggestion(keys, "copilot", machineId);

  const snap = flow.snapshot;
  const accounts = snap?.accounts ?? [];
  const activeOAuth = activeCopilotDefault(accounts, snap?.defaultGithubUserId ?? null);
  const activeHereCount = accounts.filter((account) => account.state === "active" && account.availableHere).length;
  const availableOnCloudCount = accounts.filter((account) => account.state === "active" && account.availableOnCloud).length;
  const canSwitchDefault = !isCloudView && activeHereCount > 1;

  // Merge matching local `copilot login` silently into its OAuth card.
  const localLogin = !isCloudView ? snap?.localCopilotLogin ?? null : null;
  const localGh = !isCloudView ? snap?.localGhLogin ?? null : null;
  const localMatchesOAuth = Boolean(
    localLogin && accounts.some((account) => account.state === "active" && account.login.toLowerCase() === localLogin.toLowerCase()),
  );
  const unmatchedLocal = localLogin && !localMatchesOAuth ? localLogin : null;
  const unmatchedGh = !activeOAuth && !unmatchedLocal && localGh ? localGh : null;

  const keyHere = keys?.saved?.here === true;
  const environmentKey = keys?.environment[0] ?? null;
  const patInUse = !isCloudView
    && !activeOAuth
    && !unmatchedLocal
    && !unmatchedGh
    && (keyHere ? Boolean(keys?.saved && providerKeyEligible(keys.saved)) : Boolean(environmentKey));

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

  const count = isCloudView
    ? availableOnCloudCount || undefined
    : (activeHereCount + (unmatchedLocal ? 1 : 0)) || undefined;

  return (
    <>
      <ProviderPanel
        title={isCloudView ? "GitHub accounts" : "Accounts"}
        count={count}
        bodyStyle={{ gap: 12 }}
        actions={(
          <>
            {snap?.copilotAppConfigured !== false ? (
              <button
                type="button"
                className="kit-btn"
                data-size="sm"
                disabled={flow.busy !== null}
                onClick={() => void flow.startSignIn()}
              >
                <Plus size={11} weight="bold" /> Add GitHub account
              </button>
            ) : null}
            {!isCloudView && !inCloudLane && keys ? (
              <AddApiKeyButton keys={keys} offered={suggestion.shown} onOpen={keySheet.open} />
            ) : null}
          </>
        )}
      >
        {flow.loading && !snap ? (
          <span className="ade-pv-signcard-note ade-pv-signin-line">
            <ArrowsClockwise size={12} className="animate-spin motion-reduce:animate-none" /> Reading accounts…
          </span>
        ) : null}

        {flow.error ? (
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

        {/* 1-click reuse of connected DAEX for GitHub account — zero extra modal */}
        {snap?.reusableGithubApp ? (
          <SignInCard
            layout="row"
            name={`@${snap.reusableGithubApp.login}`}
            mask
            icon={<GithubLogo size={14} aria-hidden />}
            tags={<span className="ade-pv-signcard-note">Connected GitHub · Ready for all computers and {BRAND.CLOUD_NAME}</span>}
            actions={(
              <button
                type="button"
                className="kit-btn"
                data-size="sm"
                data-tone="accent"
                disabled={flow.busy !== null}
                onClick={() => void flow.reuseGithub()}
              >
                {flow.busy === "reuse" ? "Enabling…" : "Use connected GitHub"}
              </button>
            )}
          />
        ) : null}

        {/* Connected DAEX Copilot OAuth accounts */}
        {accounts.map((account) => {
          const isActiveHere = !isCloudView && activeOAuth?.githubUserId === account.githubUserId;
          const isAllowed = isCloudView ? account.availableOnCloud : account.availableHere;
          const needsReauth = account.state === "needs_reauth";
          const isActive = account.state === "active" && isAllowed;
          const badge = needsReauth
            ? "Sign-in expired"
            : isActiveHere
              ? "New chats"
              : isCloudView && isActive
                ? "Active"
                : !isAllowed
                  ? (isCloudView ? `Off on ${BRAND.CLOUD_NAME}` : "Off here")
                  : null;
          const badgeTone = needsReauth ? "warning" : isActiveHere || (isCloudView && isActive) ? "accent" : "neutral";
          const sourceText = account.source === "github_app" ? "Connected GitHub" : "GitHub";
          return (
            <SignInCard
              key={account.githubUserId}
              layout={isActiveHere ? "card" : "row"}
              name={`@${account.login}`}
              mask
              icon={<GithubLogo size={14} aria-hidden />}
              inUse={isActiveHere || (isCloudView && isActive)}
              muted={!isActive}
              badge={badge}
              badgeTone={badgeTone}
              busy={flow.busy === `default:${account.githubUserId}`}
              onSelect={canSwitchDefault && isActive && !isActiveHere ? () => void flow.setDefault(account.githubUserId) : null}
              tags={(
                <>
                  <span className="ade-pv-signcard-note">{sourceText}</span>
                  {snap?.accountReachable ? (
                    <WhereScopePicker
                      value={account.where}
                      machines={scopes.machines}
                      loading={scopes.machinesLoading}
                      error={scopes.machinesError}
                      onRetry={scopes.retryMachines}
                      disabled={flow.busy !== null}
                      onChange={(next) => void flow.setWhere(account.githubUserId, next)}
                    />
                  ) : null}
                </>
              )}
              actions={(
                <>
                  {needsReauth ? (
                    <button
                      type="button"
                      className="kit-btn"
                      data-size="sm"
                      disabled={flow.busy !== null}
                      onClick={() => void flow.startSignIn()}
                    >
                      Reconnect
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="kit-btn kit-btn-ghost"
                    data-size="sm"
                    disabled={flow.busy !== null}
                    onClick={() => void confirmDisconnect(account)}
                  >
                    {flow.busy === `remove:${account.githubUserId}` ? "Disconnecting…" : "Disconnect"}
                  </button>
                </>
              )}
            >
              {isActiveHere ? <CopilotUsage snapshot={usageSnapshot} login={account.login} pin={pin} /> : null}
            </SignInCard>
          );
        })}

        {/* Local-only `copilot login` when it does not match any OAuth account */}
        {unmatchedLocal ? (
          <SignInCard
            layout={!activeOAuth ? "card" : "row"}
            name={`@${unmatchedLocal}`}
            mask
            icon={<TerminalWindow size={14} aria-hidden />}
            inUse={!activeOAuth}
            badge={!activeOAuth ? "New chats" : "Local login"}
            badgeTone={!activeOAuth ? "accent" : "neutral"}
            tags={<span className="ade-pv-signcard-note">Local `copilot login` · {where} only</span>}
            actions={(
              <SignOutHere
                provider="copilot"
                label="GitHub Copilot"
                onDone={() => {
                  void flow.reload(true);
                  onChanged?.();
                }}
              />
            )}
          >
            {!activeOAuth ? <CopilotUsage snapshot={usageSnapshot} login={unmatchedLocal} pin={pin} /> : null}
          </SignInCard>
        ) : null}

        {/* Local-only `gh auth` fallback */}
        {unmatchedGh ? (
          <SignInCard
            layout="card"
            name={`@${unmatchedGh}`}
            mask
            icon={<TerminalWindow size={14} aria-hidden />}
            inUse
            badge="New chats"
            tags={<span className="ade-pv-signcard-note">Via GitHub CLI (gh) · {where} only</span>}
          >
            <CopilotUsage snapshot={usageSnapshot} login={unmatchedGh} pin={pin} />
          </SignInCard>
        ) : null}

        {/* Compact single-row Copilot token (machine view) */}
        {!isCloudView && keys ? (
          <>
            {keys.error ? (
              <Banner
                layout="inline"
                model={{
                  id: "copilot-key-read",
                  tone: "warning",
                  title: keys.error,
                  actions: [{ label: "Try again", variant: "secondary", onClick: () => void keys.reload() }],
                }}
              />
            ) : null}
            <ApiKeyAccountCard
              keys={keys}
              inUse={patInUse}
              onSelect={null}
              onManage={keySheet.open}
              onReplace={keySheet.replace}
              note="Uses your Copilot plan"
            />
            {suggestion.shown ? (
              <ApiKeySuggestionCard
                keys={keys}
                onDismiss={suggestion.dismiss}
                placeName={where}
                onManage={keySheet.open}
              />
            ) : null}
            {!keyHere && !keys.loading && environmentKey ? (
              <EnvironmentKeyCard
                name="Copilot token"
                envVar={environmentKey.envVar ?? "COPILOT_GITHUB_TOKEN"}
                tail={environmentKey.maskedTail ?? null}
                inUse={patInUse}
              />
            ) : null}
            <ExtraKeyCards keys={keys} placeName={where} onChanged={onChanged} />
          </>
        ) : null}

        {/* Empty state */}
        {!flow.loading && accounts.length === 0 && !snap?.reusableGithubApp && !unmatchedLocal && !unmatchedGh && !keyHere ? (
          <p className="ade-pv-signcard-note">
            {isCloudView
              ? `Sign in with GitHub once to use Copilot across your computers and ${BRAND.CLOUD_NAME}.`
              : `Sign in with GitHub to use Copilot on ${where} and ${BRAND.CLOUD_NAME}, or add a fine-grained Copilot token.`}
          </p>
        ) : null}

        {/* Secondary device-code sign-in collapsed by default */}
        {!isCloudView ? (
          <div className="ade-pv-signin-more">
            <button
              type="button"
              className="ade-pv-keysheet-link"
              aria-expanded={moreOpen}
              onClick={() => setMoreOpen((open) => !open)}
            >
              More sign-in options <CaretDown size={11} weight="bold" aria-hidden />
            </button>
            {moreOpen ? (
              <div className="ade-pv-signin-more-body">
                <button
                  type="button"
                  className="kit-btn"
                  data-size="sm"
                  onClick={() => setDeviceSheetOpen(true)}
                >
                  Sign in on {where} only (device code)
                </button>
                <span className="ade-sif-hint">
                  Runs `copilot login --device-code` on {where}. Stays on that computer only.
                </span>
              </div>
            ) : null}
          </div>
        ) : null}
      </ProviderPanel>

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
