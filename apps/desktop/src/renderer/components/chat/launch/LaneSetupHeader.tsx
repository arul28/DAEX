import React, { useState } from "react";
import { ArrowRight, CaretRight, Check, Lightning } from "@phosphor-icons/react";
import type { ChatLaunchCloudState, ChatLaunchSnapshot } from "../../../../shared/types";
import {
  LANE_SETUP_CARD_TEMPLATE_METRIC,
  chatLaunchStageDurationMs,
  chatLaunchStartedAt,
  formatChatLaunchDuration,
  isChatLaunchRefused,
  type ChatLaunchMilestone,
  type ChatLaunchMilestoneId,
} from "../../../../shared/chatLaunch";
import { CLOUD_WARM_SNAPSHOT_LABEL, isWarmSnapshotLaunch } from "../../../../shared/accountCloudLaunches";
import { cloudCatalogOf } from "../../../../shared/adeCloud";
import { cloudSizeNameOf, cloudSizeOfFields } from "../../../../shared/cloudTiers";
import { repositoryLabel } from "../../../../shared/codeHost";
import { getModelById, resolveProviderGroupForModel } from "../../../../shared/modelRegistry";
import { useCloudAccount } from "../../../state/cloudAccountStore";
import { cn } from "../../ui/cn";
import { Dialog } from "../../ui/dialog";
import { BranchIcon, LaneIcon } from "../../ui/vcsIcons";
import { LaneNamingLabel } from "../../terminals/LaneNamingLabel";
import { ProviderLogo } from "../../shared/ProviderLogos";
import { providerBrand, providerThemeVars } from "../../settings/providers/providerBrand";
import { SignInBrandLogo } from "../../settings/providers/signInSheetParts";
import "../integrationConnectCard.css";
import "../providerSignInCard.css";
import "../promptCard.css";
import { CloudSignInStep } from "./CloudSignInStep";
import { LaunchProgressRail, launchRailStages } from "./LaunchProgressRail";
import { useLaunchDurationText } from "./launchClock";
import {
  CloudDrift,
  StepCardCloudMark,
  StepCardHeader,
  StepCardWarningBadge,
  TILE_TONE,
} from "./stepCardParts";

const READY_WORDS: Record<ChatLaunchMilestoneId, string> = {
  workspace: "workspace",
  repository: "repository",
  environment: "environment",
  agent: "agent",
};

/** "Workspace & repository ready", over the milestones that are done. */
function readyText(milestones: readonly ChatLaunchMilestone[]): string {
  const words = milestones.map(({ id }) => READY_WORDS[id]);
  const joined = words.length > 1 ? `${words.slice(0, -1).join(", ")} & ${words[words.length - 1]}` : words[0] ?? "";
  return `${joined.charAt(0).toUpperCase()}${joined.slice(1)} ready`;
}

/** The provider the launch's agent runs on: the one that asks for a sign-in, else its model's. */
export function launchProviderId(snapshot: ChatLaunchSnapshot): string | null {
  if (snapshot.cloud?.signIn?.provider) return snapshot.cloud.signIn.provider;
  const model = snapshot.modelId ? getModelById(snapshot.modelId) : undefined;
  return model ? resolveProviderGroupForModel(model) : null;
}

/** The provider's logo as an app icon, as on the prompt cards; a lane with no agent shows the lane mark. */
export function LaunchAgentMark({ provider, size = 36 }: { provider: string | null; size?: number }) {
  if (!provider) return <span className="ade-lsc-glass"><LaneIcon size={18} weight="bold" /></span>;
  return (
    <span className="ade-pc-agent" style={{ width: size, height: size }}>
      <ProviderLogo family={provider} size={Math.round(size * 0.64)} />
    </span>
  );
}

export function LaunchElapsed({ snapshot, className }: { snapshot: ChatLaunchSnapshot; className?: string }) {
  const live = !snapshot.endedAt && (snapshot.phase === "running" || snapshot.phase === "awaiting-client");
  const text = useLaunchDurationText(chatLaunchStartedAt(snapshot), snapshot.endedAt, live);
  return <span className={cn("shrink-0 tabular-nums", className)} data-testid="lane-setup-elapsed">{text}</span>;
}

/** The finished milestones in one line, while the sign-in is what matters. Opens them again. */
export function ReadySummary({ snapshot, milestones, expanded, onToggle }: {
  snapshot: ChatLaunchSnapshot;
  milestones: readonly ChatLaunchMilestone[];
  expanded: boolean;
  onToggle: () => void;
}) {
  const endedAt = milestones.reduce<string | null>((last, { endedAt: end }) => (end && (!last || Date.parse(end) > Date.parse(last)) ? end : last), null);
  const duration = endedAt ? formatChatLaunchDuration(chatLaunchStageDurationMs({ startedAt: chatLaunchStartedAt(snapshot), endedAt })) : "";
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={expanded}
      data-testid="lane-setup-ready-summary"
      className="ade-lsc-line w-full text-left text-fg/68 transition-colors hover:text-fg/90"
    >
      <span className="ade-lsc-slot">
        <span className={cn("grid h-[22px] w-[22px] place-items-center rounded-[6px] border", TILE_TONE.done)}>
          <Check size={12} weight="bold" aria-hidden />
        </span>
      </span>
      <span className="min-w-0 flex-1 truncate">{readyText(milestones)}</span>
      <span className="shrink-0 tabular-nums text-fg/50">{duration}</span>
      <span className="grid h-4 w-4 shrink-0 place-items-center">
        <CaretRight size={10} weight="bold" aria-hidden className={cn("text-fg/45 transition-transform duration-150", expanded && "rotate-90")} />
      </span>
    </button>
  );
}

/**
 * The slide-out's sign-in: who it is for and one button. The step itself (link,
 * code, other models) is in the chat. A launch with no chat to open yet (a CLI
 * session, a lane) has no other place for it, so there it opens in a dialog.
 */
export function CompactSignIn({ snapshot, signIn, onOpen }: {
  snapshot: ChatLaunchSnapshot;
  signIn: NonNullable<ChatLaunchCloudState["signIn"]>;
  onOpen: (() => void) | null;
}) {
  const [dialogOpen, setDialogOpen] = useState(false);
  const brandId = signIn.provider ?? signIn.label.toLowerCase();
  const brand = providerBrand(brandId);
  return (
    <div
      data-testid="lane-setup-compact-sign-in"
      className="ade-lsc-sign-in"
      data-light={brand.lightBanner ? "true" : undefined}
      style={{ ...brand.banner, ...providerThemeVars(brand), ["--ig-accent" as string]: brand.accent }}
    >
      <SignInBrandLogo providerId={brandId} size={20} />
      <b>Sign in to {signIn.label}</b>
      <button
        type="button"
        className="ade-icc-primary ade-icc-primary-brand ade-psc-primary"
        data-neutral={brand.neutral ? "true" : undefined}
        onClick={() => (onOpen ? onOpen() : setDialogOpen(true))}
      >
        Sign in
        <ArrowRight size={12} weight="bold" aria-hidden />
      </button>
      {onOpen ? null : (
        <Dialog open={dialogOpen} onOpenChange={setDialogOpen} title="Finish setting up your lane" size="md">
          <LaunchSignInStep snapshot={snapshot} signIn={signIn} className="pb-4" />
        </Dialog>
      )}
    </div>
  );
}

export function LaunchSignInStep({ snapshot, signIn, className, metaClassName }: {
  snapshot: ChatLaunchSnapshot;
  signIn: NonNullable<ChatLaunchCloudState["signIn"]>;
  className?: string;
  metaClassName?: string;
}) {
  return (
    <CloudSignInStep
      signIn={signIn}
      cli={snapshot.kind === "cli"}
      instanceId={snapshot.cloud?.instanceId ?? null}
      machineKey={snapshot.cloud?.machineKey}
      launchId={snapshot.launchId}
      currentModelId={snapshot.modelId ?? null}
      cloudOs={snapshot.cloud?.os ?? null}
      testId="lane-setup-sign-in"
      className={className}
      metaClassName={metaClassName}
    />
  );
}

export function DetailsList({ snapshot, compact, errorText }: {
  snapshot: ChatLaunchSnapshot;
  compact: boolean;
  errorText: string | null;
}) {
  const rows: Array<[string, string, boolean?]> = [];
  if (snapshot.branchRef) rows.push(["Branch", snapshot.branchRef.replace(/^refs\/heads\//, ""), true]);
  if (snapshot.baseRef) rows.push(["Base", snapshot.baseRef, true]);
  if (snapshot.worktreePath) rows.push(["Worktree", snapshot.worktreePath, true]);
  if (snapshot.templateName) rows.push([LANE_SETUP_CARD_TEMPLATE_METRIC, snapshot.templateName]);
  if (errorText) rows.push(["Error", errorText]);
  if (rows.length === 0) return null;
  return (
    <dl
      data-testid="lane-setup-details"
      className={cn(
        "mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 rounded-md border border-fg/[0.05] bg-black/[0.12] px-2.5 py-2",
        compact ? "text-[10.5px]" : "text-[length:calc(var(--chat-font-size)*11/14)]",
      )}
    >
      {rows.map(([label, value, mono]) => (
        <React.Fragment key={label}>
          <dt className="text-fg/35">{label}</dt>
          <dd className={cn("min-w-0 truncate", label === "Error" ? "text-amber-200/80" : "text-fg/60", mono && "font-mono")} title={value}>
            {value}
          </dd>
        </React.Fragment>
      ))}
    </dl>
  );
}

export function LaneSetupHeader({
  snapshot,
  title,
  milestones,
}: {
  snapshot: ChatLaunchSnapshot;
  title: string;
  milestones: readonly ChatLaunchMilestone[];
}) {
  const failed = snapshot.phase === "failed";
  const refused = isChatLaunchRefused(snapshot);
  const { cloud } = snapshot;
  const account = useCloudAccount(cloud != null);
  const base = snapshot.baseRef ?? (snapshot.branchRef ? snapshot.branchRef.replace(/^refs\/heads\//, "") : null);
  const repository = cloud ? repositoryLabel(cloud.projectOrigin) : null;
  const sizeId = cloud && cloud.os !== "mac" ? cloudSizeOfFields(cloud) : null;
  const size = cloud?.os === "mac" ? "Mac" : sizeId ? cloudSizeNameOf(cloudCatalogOf(account), sizeId) : null;
  const makingComputer = cloud != null && snapshot.stages.some((stage) => stage.id === "computer" && stage.status === "running");
  return (
    <StepCardHeader
      backdrop={makingComputer ? <CloudDrift /> : null}
      mark={cloud
        ? <StepCardCloudMark failed={failed} />
        : <><LaunchAgentMark provider={launchProviderId(snapshot)} />{failed ? <StepCardWarningBadge /> : null}</>}
      title={title}
      titleTestId="lane-setup-title"
      meta={(
        <>
          <span title={snapshot.laneName}>
            <LaneIcon size={12} className="shrink-0" />
            <span className="min-w-0 truncate"><LaneNamingLabel laneName={snapshot.laneName} naming={snapshot.laneNaming} /></span>
          </span>
          {repository ? <span title={repository}><span className="min-w-0 truncate">{repository}</span></span> : null}
          {!cloud && base ? (
            <span title={base}>
              <BranchIcon size={12} className="shrink-0" />
              <span className="min-w-0 truncate">{base}</span>
            </span>
          ) : null}
          {size ? <span>{size}</span> : null}
          {isWarmSnapshotLaunch(cloud?.snapshot) ? (
            <span title={CLOUD_WARM_SNAPSHOT_LABEL}>
              <Lightning size={11} weight="fill" className="shrink-0" />
              <span className="min-w-0 truncate" data-testid="lane-setup-warm-snapshot">{CLOUD_WARM_SNAPSHOT_LABEL}</span>
            </span>
          ) : null}
        </>
      )}
      // A refused launch made nothing, so it has no time and no steps to show.
      trailing={refused ? null : <LaunchElapsed snapshot={snapshot} className="ade-lsc-time" />}
      rail={refused ? null : <LaunchProgressRail stages={launchRailStages(milestones)} cloud={cloud != null} className="ade-lsc-rail" />}
    />
  );
}
