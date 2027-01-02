/**
 * Unified wrappers for DAEX's built-in integrations (GitHub, Linear, Jira)
 * inside Settings › Integrations — zero top-level `ProjectCopyBar`.
 *
 * - **GitHub**: Account GitHub App + an "On each computer" status card (like
 *   Settings › Providers #2897) when the account has 2+ computers; picking a
 *   computer scopes the local CLI/PAT controls underneath to that computer.
 * - **Linear & Jira**: The project's own, on every computer. The page asks
 *   this computer's copy or the first online copy, and with no copy online the
 *   account (`useAccountProjectPage`); it is one page through all of that, and
 *   its first line says which computers the connection reaches.
 */

import React, { useEffect, useMemo, useState } from "react";
import { CheckCircle, GitBranch, GitPullRequest } from "@phosphor-icons/react";
import type { GitHubStatus } from "../../../../shared/types";
import { BRAND } from "../../../../shared/brand";
import { machineScopeUpdateMessage } from "../../../../shared/machineScope";
import { isWebClientMode } from "../../../lib/webClientMode";
import { connectGithubForCloud } from "../../../lib/githubConnect";
import { signOutGithubAccountApp, useGithubAccountApp } from "../../../lib/useGithubAccountApp";
import { refreshCloudAccount, useCloudAccount } from "../../../state/cloudAccountStore";
import { confirmDialog } from "../../ui/dialog";
import { showToast } from "../../app/toast/toastStore";
import {
  CloudFreeGithubHold,
  cloudFreeCreditsHoldActions,
  freeModelsLockHold,
  freePlanGithubHold,
  useCloudFreeUnlock,
} from "../cloudDashboard/CloudFreeGithubNotice";
import { openCloudPlanSettings } from "../../remoteTargets/openCloudPlanSettings";
import { useStreamerMode } from "../../../lib/streamerMode";
import { useAppStore } from "../../../state/appStore";
import { SettingsSubPageHeader } from "../primitives";
import { SettingsEmptyPage, type SettingsEmptyPoint } from "../primitives/SettingsEmptyPage";
import { IntegrationTile, PlugArt } from "../../chat/promptCardArt";
import "../../chat/promptCard.css";
import { integrationBrand } from "./integrationBrand";
import { useCurrentProject } from "../../../lib/useCurrentProject";
import { withMachineTimeout } from "../../../state/projectMachines";
import { accountReadStamp } from "../../../state/accountScopedStorage";
import { isReadStillOwned, useAccountOwnedDropEpoch } from "../../../state/accountOwnedCaches";
import { Banner } from "../../ui/notice";
import { useAutoUpdateSnapshot } from "../../app/useAutoUpdateSnapshot";
import { MachineAvatar, machineFormFactor } from "../../remoteTargets/MachineIdentity";
import { GitHubIntegrationSection } from "../GitHubIntegrationSection";
import type { IntegrationTone } from "./IntegrationChrome";
import { LinearSection } from "../LinearSection";
import { JiraSection } from "../JiraSection";
import { NoProjectCopyNotice } from "../ProjectComputersNotice";
import { ProjectCopyScopeProvider, settingsCopyScope, useAccountProjectPage, useOpenProjectKey, useProjectCopyPage } from "../ProjectCopyScope";
import { SettingsMachineScopeProvider } from "../SettingsMachineScope";
import { useLeaveSettingsForHome } from "../useLeaveSettingsForHome";
import { machineRouteAnswers, routedPageFor, settingsMachinePageFor } from "../SettingsMachinesNav";
import { useSettingsMachines } from "../machines/settingsMachinesContext";
import { useMachineFacts } from "../machines/machineFacts";
import "./integrationStyles";

type ComputerGitHubRead =
  | { phase: "loading" }
  | { phase: "offline" }
  /** Its DAEX is too old to answer for the computer, and it has no copy of this project to ask through. */
  | { phase: "outdated" }
  | { phase: "error" }
  | { phase: "ok"; status: GitHubStatus };

function describeComputerGitHub(read: ComputerGitHubRead): { tone: IntegrationTone; text: string } {
  if (read.phase === "loading") return { tone: "checking", text: "Checking…" };
  if (read.phase === "offline") return { tone: "neutral", text: "Offline" };
  if (read.phase === "outdated") return { tone: "neutral", text: `Update ${BRAND.NAME}` };
  if (read.phase === "error") return { tone: "neutral", text: "Couldn't check" };
  const s = read.status;
  if (s.credentialStoreUnreadable || s.authFailure) return { tone: "warn", text: "Needs attention" };
  if (s.connected) {
    const login = s.userLogin ? ` as ${s.userLogin}` : "";
    const appRead = s.authSource === "account_app" || s.authSource === "app";
    const ghWrite = s.writeAuthSource === "gh";
    if (appRead && ghWrite) return { tone: "ok", text: `App + gh CLI${login}` };
    if (s.authSource === "gh" || ghWrite) return { tone: "ok", text: `gh CLI${login}` };
    if (s.authSource === "pat" || s.writeAuthSource === "pat") return { tone: "ok", text: `Token${login}` };
    if (appRead) return { tone: "ok", text: `GitHub App${login}` };
    return { tone: "ok", text: `Connected${login}` };
  }
  return { tone: "neutral", text: "Not signed in" };
}

/**
 * GitHub on the web with no project open. Only the account's own connection
 * can answer; the rest of the page asks a computer, and there is none.
 */
const GITHUB_POINTS: readonly SettingsEmptyPoint[] = [
  { icon: <GitBranch size={18} weight="duotone" />, title: "Your code", text: "Open a repository, and each task gets its own branch." },
  { icon: <GitPullRequest size={18} weight="duotone" />, title: "Pull requests", text: "Agents open them, and you review and merge them here." },
  { icon: <CheckCircle size={18} weight="duotone" />, title: "Checks and reviews", text: "Agents can fix a failed check or answer a comment." },
];

function GitHubAccountPage() {
  const github = useGithubAccountApp();
  const cloudAccount = useCloudAccount(true);
  const creditsHold = freePlanGithubHold(cloudAccount);
  const freeModelsHold = !creditsHold && cloudAccount?.freeModels?.locked
    ? freeModelsLockHold(cloudAccount.freeModels.locked)
    : null;
  const activeHold = creditsHold ?? (freeModelsHold && freeModelsHold.reason !== "no_github" ? freeModelsHold : null);
  const activeHoldPurpose = creditsHold ? "credits" as const : "free-models" as const;
  const { busy: cardBusy, addCard } = useCloudFreeUnlock({ purpose: activeHoldPurpose });
  const [disconnecting, setDisconnecting] = useState(false);
  const login = useStreamerMode() ? null : github.status?.githubLogin?.trim() || null;
  const goHome = useLeaveSettingsForHome();
  if (!github.loaded) return null;
  const handleDisconnect = async () => {
    const confirmed = await confirmDialog({
      title: `Disconnect GitHub from your ${BRAND.NAME} account?`,
      message: `Every computer on your ${BRAND.NAME} account stops using this sign-in until you connect again.`,
      confirmLabel: "Disconnect",
      destructive: true,
    });
    if (!confirmed) return;
    setDisconnecting(true);
    try {
      const result = await signOutGithubAccountApp();
      if (result.superseded) return;
      if (!result.ok) {
        showToast({ tone: "error", title: "Couldn't disconnect GitHub", message: "Check your connection and try again." });
        return;
      }
      refreshCloudAccount();
      showToast({
        tone: "success",
        title: "GitHub disconnected",
        message: result.deletedAtGitHub
          ? `GitHub is disconnected from your ${BRAND.NAME} account.`
          : `GitHub is disconnected from your ${BRAND.NAME} account. Also remove ${BRAND.NAME} from your authorized GitHub apps if needed.`,
      });
    } finally {
      setDisconnecting(false);
    }
  };
  return (
    <>
      <SettingsSubPageHeader title="GitHub" backLabel="Back to Integrations" />
      {github.connected && activeHold && activeHold.reason !== "no_github" ? (
        <div style={{ marginBottom: 16 }}>
          <CloudFreeGithubHold
            hold={activeHold}
            purpose={activeHoldPurpose}
            plusIncludedMilli={cloudAccount?.catalog?.plans?.plus?.includedMilli ?? null}
            actions={cloudFreeCreditsHoldActions(activeHold, {
              addCard: () => void addCard(),
              cardBusy,
              connectGithub: () => connectGithubForCloud("settings", { waitingToast: true }),
              switchGithub: () => connectGithubForCloud("settings", { pickAccount: true, waitingToast: true }),
              connecting: github.connecting,
              seePlans: openCloudPlanSettings,
              checkAgain: refreshCloudAccount,
            })}
          />
        </div>
      ) : null}
      <SettingsEmptyPage
        art={<span className="ade-empty-page-plug"><PlugArt app={<IntegrationTile brand={integrationBrand("github")} size={56} />} state={github.connected ? "in" : github.connecting ? "near" : "apart"} /></span>}
        sky="24% 58%"
        title={github.connected
          ? <>GitHub is connected{login ? <span data-ph-mask="">{` as ${login}`}</span> : null}</>
          : github.needsReauth ? "Connect GitHub again" : "Work on your own repositories"}
        text={github.connected
          ? `Your agents can use your repositories. Start a task and pick one, and this page fills in with that project's GitHub settings.`
          : github.needsReauth
            ? "GitHub ended the sign-in. Your projects are safe. Connect again to keep opening repositories and pull requests."
            : "Connect GitHub so your agents can open your code, push their changes and make pull requests. You choose which repositories they see."}
        actions={(
          <>
            {github.connected ? (
              <>
                <button type="button" className="ade-modern-btn" data-tone="primary" onClick={goHome}>
                  Start a task
                </button>
                <button
                  type="button"
                  className="ade-modern-btn"
                  disabled={github.connecting || disconnecting}
                  onClick={() => connectGithubForCloud("settings", { pickAccount: true, waitingToast: true })}
                >
                  {github.connecting ? "Waiting for GitHub…" : "Switch GitHub account"}
                </button>
                <button
                  type="button"
                  className="ade-modern-btn"
                  data-variant="link"
                  disabled={disconnecting || github.connecting}
                  onClick={() => void handleDisconnect()}
                >
                  {disconnecting ? "Disconnecting" : "Disconnect"}
                </button>
              </>
            ) : (
              <>
                <button type="button" className="ade-modern-btn" data-tone="primary" onClick={() => connectGithubForCloud("settings", { waitingToast: true })}>
                  {github.connecting ? "Waiting for GitHub…" : "Connect GitHub"}
                </button>
                <button type="button" className="ade-modern-btn" onClick={goHome}>
                  Start without GitHub
                </button>
              </>
            )}
          </>
        )}
        points={GITHUB_POINTS}
      />
    </>
  );
}

export function UnifiedGitHubPage() {
  const projectOpen = useAppStore((state) => state.projectBinding) != null;
  return isWebClientMode() && !projectOpen ? <GitHubAccountPage /> : <GitHubComputersPage />;
}

function GitHubComputersPage() {
  const isWeb = isWebClientMode();
  const { machines, machineNames } = useSettingsMachines();
  const updateSnapshot = useAutoUpdateSnapshot();
  const facts = useMachineFacts(machines, updateSnapshot.currentVersion || null, !isWeb);
  const dropEpoch = useAccountOwnedDropEpoch();
  const copy = useProjectCopyPage(settingsCopyScope("integrations"));

  const [pickedMachineId, setPickedMachineId] = useState<string | null>(null);
  const [reads, setReads] = useState<Record<string, ComputerGitHubRead>>({});

  const machineList = useMemo(() => {
    return machines.map((machine) => {
      const page = settingsMachinePageFor(machine);
      const name = machineNames.get(machine.machineId) ?? machine.machineName;
      const fact = facts.get(machine.machineId);
      const copyPin = machine.isThisMachine
        ? (machine.pin ?? machine.binding ?? (copy.page?.isThisMachine ? copy.page.pin : null))
        : (machine.pin ?? machine.binding ?? null);
      // The sign-in is the computer's own, so one without a copy of this project answers for itself.
      const pin = copyPin ?? (machineRouteAnswers(page, "github") ? page.machineRoute : null);
      return {
        machine,
        page: copyPin ? page : routedPageFor(page, "github") ?? page,
        name,
        colorKey: fact?.colorKey ?? machine.machineId,
        platform: fact?.platform ?? "unknown",
        pin,
      };
    });
  }, [copy.page, facts, machineNames, machines]);

  const machineListKey = useMemo(
    () => machineList.map((m) => `${m.machine.machineId}:${m.page.online ? "1" : "0"}:${m.pin?.key ?? "local"}`).join("|"),
    [machineList],
  );

  useEffect(() => {
    if (isWeb || machineList.length < 2) return undefined;
    let cancelled = false;
    const stamp = accountReadStamp();
    for (const entry of machineList) {
      if (!entry.machine.isThisMachine && !entry.page.online) {
        setReads((prev) => ({ ...prev, [entry.machine.machineId]: { phase: "offline" } }));
        continue;
      }
      if (!entry.pin) {
        setReads((prev) => ({ ...prev, [entry.machine.machineId]: { phase: "outdated" } }));
        continue;
      }
      setReads((prev) => ({ ...prev, [entry.machine.machineId]: prev[entry.machine.machineId] ?? { phase: "loading" } }));
      const cacheKey = entry.pin.key;
      const call = entry.machine.isThisMachine
        ? window.ade.github.getStatus(undefined, entry.pin)
        : withMachineTimeout(window.ade.github.getStatus(undefined, entry.pin), entry.name);
      void call.then(
        (status) => {
          if (cancelled || !isReadStillOwned(cacheKey, stamp)) return;
          setReads((prev) => ({ ...prev, [entry.machine.machineId]: { phase: "ok", status } }));
        },
        () => {
          if (cancelled || !isReadStillOwned(cacheKey, stamp)) return;
          setReads((prev) => ({ ...prev, [entry.machine.machineId]: { phase: "error" } }));
        },
      );
    }
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dropEpoch, isWeb, machineListKey]);

  const activeEntry = useMemo(() => {
    if (pickedMachineId) {
      const found = machineList.find((m) => m.machine.machineId === pickedMachineId);
      if (found) return found;
    }
    return machineList.find((m) => m.machine.isThisMachine && m.pin != null)
      ?? machineList.find((m) => m.pin != null && (m.machine.isThisMachine || m.page.online))
      ?? machineList.find((m) => m.machine.isThisMachine)
      ?? machineList[0]
      ?? null;
  }, [machineList, pickedMachineId]);

  const activeScope = useMemo(() => {
    if (!activeEntry || !activeEntry.pin) return null;
    if (activeEntry.machine.isThisMachine && copy.page?.isThisMachine) return copy.page;
    return activeEntry.page;
  }, [activeEntry, copy.page]);

  return (
    <div className="ade-ig-unified-builtin">
      {!isWeb && machineList.length >= 2 && activeEntry ? (
        <div className="ade-ig-project-context">
          <MachineAvatar
            colorKey={activeEntry.colorKey}
            name={activeEntry.name}
            platform={activeEntry.platform}
            formFactor={machineFormFactor({ name: activeEntry.name })}
            size={16}
          />
          <span>
            Showing GitHub on <strong>{activeEntry.name}</strong>
            {activeEntry.machine.isThisMachine ? " (this computer)" : ""}.
          </span>
        </div>
      ) : null}

      {activeScope ? (
        <SettingsMachineScopeProvider key={activeScope.pin?.key ?? activeScope.machineId} scope={activeScope}>
          <GitHubIntegrationSection />
        </SettingsMachineScopeProvider>
      ) : (
        <GitHubIntegrationSection />
      )}

      {!isWeb && machineList.length >= 2 ? (
        <section className="kit-card ade-gh-computers">
          <header className="kit-card-head">
            <span>On each computer</span>
            <span className="kit-card-head-count">{machineList.length}</span>
          </header>
          <div className="kit-card-body" data-flush="true">
            {machineList.map((entry) => {
              const read = reads[entry.machine.machineId] ?? { phase: "loading" };
              const summary = describeComputerGitHub(read);
              const selected = activeEntry?.machine.machineId === entry.machine.machineId;
              const disabled = !entry.pin || (!entry.machine.isThisMachine && !entry.page.online);
              const disabledTitle = !entry.machine.isThisMachine && !entry.page.online
                ? `${entry.name} is offline`
                : !entry.pin
                  ? machineScopeUpdateMessage(entry.name)
                  : undefined;
              return (
                <button
                  key={entry.machine.machineId}
                  type="button"
                  className="kit-row ade-gh-computer-row"
                  data-selected={selected ? "true" : undefined}
                  aria-current={selected ? "true" : undefined}
                  disabled={disabled}
                  title={disabled ? disabledTitle : `Show GitHub settings on ${entry.name}`}
                  onClick={() => setPickedMachineId(entry.machine.machineId)}
                >
                  <MachineAvatar
                    colorKey={entry.colorKey}
                    name={entry.name}
                    platform={entry.platform}
                    formFactor={machineFormFactor({ name: entry.name })}
                    size={20}
                  />
                  <span className="ade-gh-computer-name">
                    {entry.name}
                    {entry.machine.isThisMachine ? <span className="ade-scope-sub">This computer</span> : null}
                  </span>
                  <span className="ade-gh-computer-status">
                    {selected ? <span className="kit-tag ade-scope-badge">Viewing</span> : null}
                    <i className="ade-ig-dot" data-tone={summary.tone} aria-hidden />
                    {summary.text}
                  </span>
                </button>
              );
            })}
          </div>
        </section>
      ) : null}
    </div>
  );
}

export function UnifiedProjectTrackerPage({
  kind,
  standalone,
}: {
  kind: "linear" | "jira";
  standalone: boolean;
}) {
  const label = kind === "linear" ? "Linear" : "Jira";
  const { name: projectName } = useCurrentProject();
  const copy = useProjectCopyPage(settingsCopyScope("integrations"), !standalone);
  // On DAEX Web the account only reads the connection; the pages say so.
  const accountPage = useAccountProjectPage(!standalone);
  const page = copy.page ?? accountPage;
  const projectKey = useOpenProjectKey();

  if (standalone || !projectName) {
    return (
      <Banner
        layout="inline"
        model={{
          id: `tracker-standalone-${kind}`,
          tone: "neutral",
          title: `Open a project to manage ${label}.`,
          detail: `Each project has its own ${label} connection. Your ${BRAND.NAME} account keeps it for all your computers.`,
        }}
      />
    );
  }

  // Signed out, or a project with no Git remote: only its computer has the connection.
  if (!page) return <NoProjectCopyNotice what={`${label} settings for ${projectName}`} />;

  return (
    <div className="ade-ig-unified-builtin">
      <ProjectCopyScopeProvider page={page} project={projectKey}>
        {kind === "linear" ? <LinearSection /> : <JiraSection />}
      </ProjectCopyScopeProvider>
    </div>
  );
}
