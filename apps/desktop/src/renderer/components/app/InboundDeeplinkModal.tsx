import React from "react";
import { useNavigate } from "react-router-dom";
import {
  ArrowRight,
  ArrowUpRight,
  ChatCircle,
  Desktop,
  Folder,
  GitBranch,
  GitCommit,
  GitPullRequest,
  type Icon,
} from "@phosphor-icons/react";

import { BrandMark } from "../terminals/workToolBrandMarks";
import { Dialog, type DialogAction } from "../ui/dialog";
import "../projects/projectFlow.css";
import "./inboundDeeplinkModal.css";
import type {
  AppNavigationTarget,
  CreateLaneFromPrBranchPreflightResult,
  LaneSummary,
} from "../../../shared/types";
import { buildDeeplink, machineHintOfNavigationTarget, type DeeplinkEnvelope } from "../../../shared/deeplinks";
import { isWebClientMode } from "../../lib/webClientMode";
import { accountMachineDisplayName } from "../../../shared/accountDirectory";
import { sameMachineKey } from "../../../shared/machineAddress";
import { useAccountMachines } from "../../lib/account";
import { useThisMachineKey } from "../../state/accountProjectListStore";
import { openExternalUrl } from "../../lib/openExternal";
import { linearIssueRef } from "../../../shared/issueRefs";
import { openIssueInSheet } from "../../lib/issueNavigation";
import { Banner } from "../ui/notice";
import { useAppStore } from "../../state/appStore";
import { requestAddProject } from "../../state/addProjectRequest";
import { useTabCopyPin } from "../../state/repositoryScope";
import { isAdeCloudBinding } from "../../../shared/adeCloud/binding";
import { BRAND } from "../../../shared/brand";

const NO_LANE_FROM_LINK = `${BRAND.NAME} can't make a lane from a link here. Update ${BRAND.NAME}, then try again.`;

export type InboundBranchDeeplink = {
  repoOwner: string;
  repoName: string;
  branch: string;
  prNumber?: number | null;
};

/**
 * Why a link that names its repository opened nothing. `not_in_project`: the
 * repository is open, and what the link names is not in it. The others: no
 * computer in reach has the repository, and the account doesn't have it
 * (`absent`), nobody is signed in, or its projects could not be read.
 */
export type InboundLinkMiss = "not_in_project" | "absent" | "signed_out" | "unread";

/** What the link points at. */
export type InboundLinkEntity = "chat" | "lane" | "commit" | "branch";

export type InboundDeeplinkTarget =
  | ({ kind: "branch" } & InboundBranchDeeplink)
  | {
      kind: "foreign";
      entity: InboundLinkEntity;
      envelope: DeeplinkEnvelope | null;
      original: AppNavigationTarget;
      because?: InboundLinkMiss;
    }
  | {
      kind: "switch-project";
      entity: InboundLinkEntity;
      project: { rootPath: string; displayName: string; remote?: { targetId: string; projectId: string; machineName: string } };
      original: AppNavigationTarget;
    };

export type InboundDeeplinkDispatchOptions = {
  suppressUnresolved?: boolean;
  forceLocal?: boolean;
  /** The link's repository was opened for it already: a second miss is final. */
  repositoryOpened?: boolean;
  /** Wall-clock ms when an inbound call link was opened, so late arrival skips dialing. */
  callOpenedAtMs?: number;
};

export type InboundDeeplinkModalProps = {
  target: InboundDeeplinkTarget | InboundBranchDeeplink;
  onClose: () => void;
  onLaneOpened: (laneId: string) => void;
  onDispatchTarget?: (
    target: AppNavigationTarget,
    options?: InboundDeeplinkDispatchOptions,
  ) => Promise<boolean> | boolean;
  lanes: LaneSummary[];
  projectOpen?: boolean;
};

function formatActionError(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

function normalizeBranchForCompare(branch: string): string {
  const normalized = branch
    .replace(/^refs\/heads\//, "")
    .replace(/^refs\/remotes\//, "")
    .trim();
  const parts = normalized.split("/");
  if (parts.length > 1 && ["origin", "upstream"].includes(parts[0] ?? "")) {
    return parts.slice(1).join("/");
  }
  return normalized;
}

export function laneOwnedByBranch(lanes: LaneSummary[], branch: string): LaneSummary | null {
  const normalized = normalizeBranchForCompare(branch);
  return (
    lanes.find((lane) => normalizeBranchForCompare(lane.branchRef ?? "") === normalized) ?? null
  );
}

function displayBranchName(branch: string): string {
  return normalizeBranchForCompare(branch) || branch;
}

function normalizeInboundTarget(target: InboundDeeplinkTarget | InboundBranchDeeplink): InboundDeeplinkTarget {
  return "kind" in target ? target : { kind: "branch", ...target };
}

const ENTITY: Record<InboundLinkEntity, { label: string; icon: Icon }> = {
  chat: { label: "Chat", icon: ChatCircle },
  lane: { label: "Lane", icon: GitBranch },
  commit: { label: "Commit", icon: GitCommit },
  branch: { label: "Branch", icon: GitBranch },
};

function EntityIcon({ entity }: { entity: InboundLinkEntity }) {
  const Glyph = ENTITY[entity].icon;
  return <Glyph size={16} />;
}

/** The link's own words for what it opens, when it has any that a person can read. */
function linkedName(target: AppNavigationTarget): string | null {
  if (target.kind === "commit") return target.sha.slice(0, 10);
  return target.kind === "branch" ? displayBranchName(target.branch) : null;
}

/** The project a link belongs to, and what in it the link opens. */
function LinkCard({ name, repo, entity, linked, children }: {
  name?: string | null;
  repo: string | null;
  entity: InboundLinkEntity;
  linked?: string | null;
  children?: React.ReactNode;
}) {
  return (
    <div className="ade-link-card">
      <div className="ade-link-card-head">
        <span className="ade-project-well" data-tone="folder" aria-hidden>
          {name || !repo ? <Folder size={17} /> : <BrandMark brand="github" size={17} />}
        </span>
        <div className="ade-link-card-text">
          {name ? <span className="ade-link-card-name">{name}</span> : null}
          {repo ? <span className={name ? "ade-link-card-repo" : "ade-link-card-name"}>{repo}</span> : null}
        </div>
        <span className="kit-tag">{ENTITY[entity].label}{linked ? ` ${linked}` : ""}</span>
      </div>
      {children}
    </div>
  );
}

/** One more place the link can take the person: a row of the card. */
function LinkRow({ icon, label, external = false, onClick }: {
  icon: React.ReactNode;
  label: string;
  external?: boolean;
  onClick: () => void;
}) {
  return (
    <button type="button" className="ade-link-row" onClick={onClick}>
      {icon}
      <span>{label}</span>
      {external ? <ArrowUpRight size={13} /> : <ArrowRight size={13} />}
    </button>
  );
}

function targetEnvelope(target: AppNavigationTarget): DeeplinkEnvelope | null {
  if (
    (target.kind === "work"
      || target.kind === "chat"
      || target.kind === "lane"
      || target.kind === "commit"
      || target.kind === "artifact")
    && target.envelope
  ) {
    return target.envelope;
  }
  return target.kind === "branch" ? { repoOwner: target.repoOwner, repoName: target.repoName } : null;
}

/** The link again, for the owner routing: it asks that computer which project holds the chat. */
function chatLinkUrl(target: AppNavigationTarget, accountMachineKey: string): string | null {
  if ((target.kind !== "work" && target.kind !== "chat") || !target.sessionId) return null;
  return buildDeeplink({
    kind: "session",
    sessionId: target.sessionId,
    ...(target.laneId ? { laneId: target.laneId } : {}),
    ...(target.event != null ? { event: target.event } : {}),
    ...(target.offset != null ? { offset: target.offset } : {}),
    accountMachineKey,
  });
}

/** What a link that names its repository says when nothing opened, and no more than was checked. */
function linkMissCopy(because: InboundLinkMiss, entity: InboundLinkEntity): { title: string; detail: string } {
  switch (because) {
    case "not_in_project":
      return {
        title: `${ENTITY[entity].label} not found`,
        detail: entity === "commit"
          ? `${BRAND.NAME} can't show this commit. Its lane may be deleted, or on a computer that is off.`
          : `${BRAND.NAME} can't find this ${entity}. It may be deleted, or on a computer that is off.`,
      };
    case "absent":
      return { title: "Project not found", detail: `This project isn't on your ${BRAND.NAME} account, and no connected computer has a copy.` };
    case "signed_out":
      return { title: "Project not found", detail: `No connected computer has this project. Sign in to ${BRAND.NAME} to look for it on your account.` };
    case "unread":
      return { title: "Project not found", detail: `No connected computer has this project, and ${BRAND.NAME} couldn't read your account's projects.` };
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

export function InboundDeeplinkModal({
  target,
  onClose,
  onLaneOpened,
  onDispatchTarget,
  lanes,
  projectOpen = true,
}: InboundDeeplinkModalProps): React.ReactElement | null {
  const [currentTarget, setCurrentTarget] = React.useState<InboundDeeplinkTarget>(() => normalizeInboundTarget(target));
  const [preflight, setPreflight] = React.useState<CreateLaneFromPrBranchPreflightResult | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  /** A step the person takes on the chat's computer, when this one can't open it there. */
  const [openThereStep, setOpenThereStep] = React.useState<string | null>(null);
  const branchTarget = currentTarget.kind === "branch" ? currentTarget : null;
  const isBranchOnly = branchTarget ? !branchTarget.prNumber : false;
  const laneImportAvailable = typeof window.ade?.lanes?.importBranch === "function";
  // The lane goes on the tab's copy: `lanes` and `onLaneOpened` are that machine's.
  // DAEX Cloud's own tab has no computer to make it on.
  const tabPin = useTabCopyPin();
  const tabCopyPin = isAdeCloudBinding(tabPin) ? null : tabPin;
  const tabCopyPinKey = tabCopyPin?.key ?? null;
  const navigate = useNavigate();
  // A chat link that names its computer: the box says which one, and whether it is online.
  const machineHint = currentTarget.kind === "foreign" ? machineHintOfNavigationTarget(currentTarget.original) : null;
  const thisMachineKey = useThisMachineKey(machineHint != null);
  const { machines: accountMachines } = useAccountMachines(machineHint != null);

  React.useEffect(() => {
    setCurrentTarget(normalizeInboundTarget(target));
    setPreflight(null);
    setLoading(false);
    setBusy(false);
    setError(null);
  }, [target]);

  const existingLane = React.useMemo(
    () => branchTarget ? laneOwnedByBranch(lanes, branchTarget.branch) : null,
    [branchTarget, lanes],
  );

  React.useEffect(() => {
    if (!branchTarget) return;
    if (existingLane) {
      onLaneOpened(existingLane.id);
      onClose();
    }
  }, [branchTarget, existingLane, onLaneOpened, onClose]);

  React.useEffect(() => {
    if (!branchTarget) return;
    if (existingLane) return;
    if (!projectOpen) {
      setPreflight(null);
      setError(`Open this project in ${BRAND.NAME}, then open the link again.`);
      setLoading(false);
      return;
    }
    if (!tabCopyPin) {
      setPreflight(null);
      setError(null);
      setLoading(false);
      return;
    }
    if (isBranchOnly) {
      setPreflight(null);
      setError(laneImportAvailable ? null : NO_LANE_FROM_LINK);
      setLoading(false);
      return;
    }
    let cancelled = false;
    const prsApi = window.ade?.prs;
    if (!prsApi?.preflightCreateLaneFromPrBranch) {
      setError(NO_LANE_FROM_LINK);
      return;
    }
    setLoading(true);
    setError(null);
    setPreflight(null);
    void prsApi
      .preflightCreateLaneFromPrBranch({
        repoOwner: branchTarget.repoOwner,
        repoName: branchTarget.repoName,
        githubPrNumber: branchTarget.prNumber ?? undefined,
      }, tabCopyPin)
      .then((result) => {
        if (!cancelled) setPreflight(result);
      })
      .catch((err) => {
        if (!cancelled) setError(formatActionError(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [branchTarget, existingLane, isBranchOnly, laneImportAvailable, projectOpen, tabCopyPinKey]);

  if (existingLane) return null;

  const renderFrame = (
    head: { title: string; description: string; icon: React.ReactNode },
    body: React.ReactNode,
    actions: DialogAction[],
  ): React.ReactElement => (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
      panelClassName="ade-project-panel ade-project-flow"
      material="none"
      tone="accent"
      {...head}
      width={520}
      preventAutoFocus
      // This modal has never closed on Escape (a deeplink lands unannounced);
      // the scrim, the close button and the footer are its ways out.
      onEscapeKeyDown={(event) => event.preventDefault()}
      bodyStyle={{ display: "grid", gap: 12, paddingTop: 16 }}
      actions={actions}
    >
      {body != null || error ? (
        <>
          {body}
          {error ? (
            <Banner
              layout="inline"
              model={{
                id: "inbound-deeplink-error",
                tone: "error",
                title: error,
                report: { surface: "inbound_deeplink" },
              }}
            />
          ) : null}
        </>
      ) : null}
    </Dialog>
  );

  if (!branchTarget) {
    if (currentTarget.kind === "switch-project") {
      const envelope = targetEnvelope(currentTarget.original);
      const repoLabel = envelope?.repoOwner && envelope.repoName ? `${envelope.repoOwner}/${envelope.repoName}` : null;
      const remoteCopy = currentTarget.project.remote ?? null;
      const onSwitchProject = async () => {
        const switchToPath = window.ade?.project?.switchToPath;
        if ((!remoteCopy && !switchToPath) || !onDispatchTarget) {
          setError("Project switching is not available in this build.");
          return;
        }
        setBusy(true);
        setError(null);
        try {
          if (remoteCopy) {
            // The only copy is on another machine: the project opens there.
            await useAppStore.getState().switchRemoteProject(remoteCopy.targetId, remoteCopy.projectId);
          } else {
            await switchToPath!(currentTarget.project.rootPath);
          }
        } catch (err) {
          setError(formatActionError(err));
          setBusy(false);
          return;
        }
        onClose();
        void (async () => {
          for (let attempt = 0; attempt < 5; attempt += 1) {
            if (attempt > 0) await sleep(500);
            const handled = await onDispatchTarget(currentTarget.original, {
              suppressUnresolved: attempt < 4,
              forceLocal: attempt === 4,
            });
            if (handled) return;
          }
        })().catch(() => undefined);
      };

      return renderFrame(
        {
          title: `Open ${currentTarget.project.displayName}?`,
          description: remoteCopy
            ? `This link is in a project on ${remoteCopy.machineName}.`
            : "This link is in another project.",
          icon: <EntityIcon entity={currentTarget.entity} />,
        },
        <LinkCard
          name={currentTarget.project.displayName}
          repo={repoLabel}
          entity={currentTarget.entity}
          linked={linkedName(currentTarget.original)}
        />,
        [
          { label: "Cancel", onClick: onClose, disabled: busy, variant: "secondary" },
          { label: busy ? "Opening…" : "Open project", onClick: () => void onSwitchProject(), disabled: busy, variant: "solid" },
        ],
      );
    }

    if (currentTarget.kind !== "foreign") return null;
    const remoteHint = machineHint && !(thisMachineKey && sameMachineKey(machineHint, thisMachineKey)) ? machineHint : null;
    const remoteMachine = remoteHint ? accountMachines.find((entry) => sameMachineKey(entry.machineKey, remoteHint)) ?? null : null;
    const remoteName = (remoteMachine && accountMachineDisplayName(remoteMachine)) || "another computer";
    const original = currentTarget.original;
    // Its computer answered that it has no such chat.
    const missingThere = (original.kind === "work" || original.kind === "chat") && Boolean(original.missingOnMachine);
    if (remoteHint && !missingThere) {
      const url = chatLinkUrl(original, remoteHint);
      const openThere = async () => {
        const handOff = window.ade?.app?.openOwnedDeeplink;
        const step = `Open ${BRAND.NAME} on ${remoteName} to see this chat.`;
        if (!url || !handOff) {
          setOpenThereStep(step);
          return;
        }
        setBusy(true);
        setError(null);
        try {
          if (await handOff(url)) onClose();
          else setOpenThereStep(step);
        } catch (err) {
          setError(formatActionError(err));
        } finally {
          setBusy(false);
        }
      };
      // The web client can't ask a computer where its chat is, so it can't open it there.
      const canOpenThere = Boolean(remoteMachine) && !isWebClientMode();
      const detail = openThereStep ?? (!remoteMachine
        ? `That computer isn't on your ${BRAND.NAME} account here. Sign it in, then try again.`
        : !remoteMachine.online
          ? `${remoteName} is offline. Open ${BRAND.NAME} on it, then try again.`
          : canOpenThere
            ? `${BRAND.NAME} couldn't open it from here yet.`
            : `Open ${BRAND.NAME} on ${remoteName} to see this chat.`);
      return renderFrame(
        { title: `This chat is on ${remoteName}`, description: detail, icon: <Desktop size={16} /> },
        null,
        [
          { label: "Close", onClick: onClose, disabled: busy, variant: "secondary" },
          ...(remoteMachine && canOpenThere
            ? [{
              label: busy ? "Opening…" : remoteMachine.online ? `Open on ${remoteName}` : "Try again",
              onClick: () => void openThere(),
              disabled: busy || !url,
              variant: "solid" as const,
            }]
            : []),
        ],
      );
    }
    const envelope = currentTarget.envelope;
    const repoLabel = envelope?.repoOwner && envelope.repoName ? `${envelope.repoOwner}/${envelope.repoName}` : null;
    // A link that names its machine and project was routed to that project, so
    // what it points at is gone from it, not somewhere else. So is a chat its
    // computer says it doesn't have.
    const owned = missingThere || ((original.kind === "lane" || original.kind === "chat" || original.kind === "work")
      && Boolean(original.ownership?.accountMachineKey && original.ownership.projectId));
    const missingOn = !remoteHint ? "This computer" : remoteMachine ? remoteName : "Its computer";
    const { entity, because } = currentTarget;
    const entityMissing = `${ENTITY[entity].label} not found`;
    const miss: { title: string; detail: string } = missingThere
      ? { title: entityMissing, detail: `${missingOn} doesn't have this chat. It may have been archived or deleted.` }
      : owned
        ? { title: entityMissing, detail: `This ${entity} is no longer in this project. It may have been archived or deleted.` }
        : repoLabel && because
          ? linkMissCopy(because, entity)
          // No repository and no connected computer holds it: do not claim where it lives.
          : {
              title: entityMissing,
              detail: `${BRAND.NAME} can't find this ${entity} ${isWebClientMode() ? "on a connected computer" : "on this computer or a connected one"}. The link doesn't say which project it is from.`,
            };
    const repoUrl = repoLabel ? `https://github.com/${encodeURIComponent(envelope!.repoOwner!)}/${encodeURIComponent(envelope!.repoName!)}` : null;
    // The open project is another repository: a lane made here would be in the wrong one.
    const projectElsewhere = because != null && because !== "not_in_project";
    const openOnGitHub = (path: string) => {
      openExternalUrl(`${repoUrl}/${path}`);
      onClose();
    };
    const rows: React.ReactNode[] = [];
    if (repoUrl && envelope?.branch && !projectElsewhere) {
      rows.push(
        <LinkRow
          key="branch"
          icon={<GitBranch size={14} />}
          label={`Create lane from ${displayBranchName(envelope.branch)}`}
          onClick={() => {
            setError(null);
            setPreflight(null);
            setCurrentTarget({
              kind: "branch",
              repoOwner: envelope.repoOwner!,
              repoName: envelope.repoName!,
              branch: envelope.branch!,
              prNumber: envelope.prNumber ?? null,
            });
          }}
        />,
      );
    }
    if (repoUrl && envelope?.prNumber != null) {
      rows.push(
        <LinkRow
          key="pr"
          icon={<GitPullRequest size={14} />}
          label={`Open PR #${envelope.prNumber} on GitHub`}
          external
          onClick={() => openOnGitHub(`pull/${envelope.prNumber}`)}
        />,
      );
    }
    if (repoUrl && original.kind === "commit") {
      rows.push(
        <LinkRow
          key="commit"
          icon={<GitCommit size={14} />}
          label="Open commit on GitHub"
          external
          onClick={() => openOnGitHub(`commit/${encodeURIComponent(original.sha)}`)}
        />,
      );
    }
    if (envelope?.linearIssue) {
      rows.push(
        <LinkRow
          key="linear"
          icon={<BrandMark brand="linear" size={14} />}
          label={`Open Linear issue ${envelope.linearIssue}`}
          onClick={() => {
            const ref = linearIssueRef(envelope.linearIssue!);
            if (ref) openIssueInSheet({ ref, source: "deeplink" });
            onClose();
          }}
        />,
      );
    }
    const next: DialogAction | null = because === "absent" && repoUrl
      ? {
          label: "Add project",
          onClick: () => {
            onClose();
            const store = useAppStore.getState();
            if (store.project) store.openNewTab();
            requestAddProject("project-clone", repoUrl);
          },
        }
      : because === "signed_out"
        ? { label: "Sign in", onClick: () => { onClose(); navigate("/account"); } }
        : because === "unread" && onDispatchTarget
          ? { label: "Try again", onClick: () => { onClose(); void onDispatchTarget(original); } }
          : null;

    return renderFrame(
      { title: miss.title, description: miss.detail, icon: projectElsewhere ? <Folder size={16} /> : <EntityIcon entity={entity} /> },
      repoLabel || rows.length > 0
        ? repoLabel
          ? <LinkCard repo={repoLabel} entity={entity} linked={linkedName(original)}>{rows}</LinkCard>
          : <div className="ade-link-card">{rows}</div>
        : null,
      [
        { label: "Close", onClick: onClose, variant: "secondary" },
        ...(next ? [{ ...next, variant: "solid" as const }] : []),
      ],
    );
  }

  const blocking = preflight?.preflight.blockingConflict?.message ?? null;
  const noComputer = projectOpen && !tabCopyPin;
  const canConfirm = projectOpen && tabCopyPin != null && !loading && !busy
    && (isBranchOnly ? laneImportAvailable : Boolean(preflight?.preflight.canCreate) && !error);

  const p = preflight?.preflight ?? null;
  const branchName = displayBranchName(p?.headBranch ?? branchTarget.branch);
  const facts: Array<readonly [string, React.ReactNode]> = [
    ["Branch", <span key="branch" className="font-mono">{p?.baseBranch ? `${branchName} → ${p.baseBranch}` : branchName}</span>],
    ...(p ? [["Pull request", `#${p.githubPrNumber} ${p.title}`.trim()] as const]
      : branchTarget.prNumber ? [["Pull request", `#${branchTarget.prNumber}`] as const] : []),
    ...(p ? [["New lane", p.targetLaneName] as const] : []),
  ];
  const laneComputer = tabCopyPin?.kind === "remote" ? tabCopyPin.runtimeName : "this computer";

  const onConfirm = async () => {
    if (!tabCopyPin) return;
    setBusy(true);
    setError(null);
    if (isBranchOnly) {
      const lanesApi = window.ade?.lanes;
      if (!lanesApi?.importBranch) {
        setError(NO_LANE_FROM_LINK);
        setBusy(false);
        return;
      }
      try {
        const branch = branchTarget.branch.trim();
        const lane = await lanesApi.importBranch({ branchRef: branch, name: displayBranchName(branch) }, tabCopyPin);
        if (lane.id) onLaneOpened(lane.id);
        onClose();
      } catch (err) {
        setError(formatActionError(err));
      } finally {
        setBusy(false);
      }
      return;
    }
    if (!branchTarget.prNumber) return;
    const prsApi = window.ade?.prs;
    if (!prsApi?.createLaneFromPrBranch) {
      setError(NO_LANE_FROM_LINK);
      setBusy(false);
      return;
    }
    try {
      const result = await prsApi.createLaneFromPrBranch({
        repoOwner: branchTarget.repoOwner,
        repoName: branchTarget.repoName,
        githubPrNumber: branchTarget.prNumber,
      }, tabCopyPin);
      if (result.lane?.id) onLaneOpened(result.lane.id);
      onClose();
    } catch (err) {
      setError(formatActionError(err));
    } finally {
      setBusy(false);
    }
  };

  return renderFrame(
    {
      title: "Create a lane from this branch?",
      description: tabCopyPin
        ? `${BRAND.NAME} gets the branch and makes a lane for it on ${laneComputer}.`
        : `${BRAND.NAME} gets the branch and makes a lane for it.`,
      icon: <EntityIcon entity="branch" />,
    },
    <>
      <LinkCard repo={p ? `${p.repoOwner}/${p.repoName}` : `${branchTarget.repoOwner}/${branchTarget.repoName}`} entity="branch">
        <dl className="ade-link-facts" aria-busy={loading || undefined}>
          {facts.map(([label, value]) => (
            <React.Fragment key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </React.Fragment>
          ))}
          {loading ? <><dt>New lane</dt><dd>Checking the pull request…</dd></> : null}
        </dl>
      </LinkCard>
      {noComputer ? (
        <Banner
          layout="inline"
          model={{
            id: "inbound-branch-no-computer",
            tone: "warning",
            title: "No computer with this project is online",
            detail: `${isWebClientMode() ? "Turn on a computer that has it." : "Turn on a computer that has it, or add a copy to this one."} ${BRAND.NAME} makes the lane there.`,
          }}
        />
      ) : null}
      {blocking ? (
        <Banner
          layout="inline"
          model={{ id: "inbound-branch-import-blocked", tone: "error", title: blocking }}
        />
      ) : null}
    </>,
    [
      { label: "Cancel", onClick: onClose, disabled: busy, variant: "secondary" },
      {
        label: busy ? "Creating…" : "Create lane",
        icon: <GitBranch size={13} />,
        onClick: () => void onConfirm(),
        disabled: !canConfirm,
        variant: "solid",
      },
    ],
  );
}
