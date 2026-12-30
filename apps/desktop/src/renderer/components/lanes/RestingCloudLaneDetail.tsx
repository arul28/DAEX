import { useState } from "react";
import { useGatedReadEffect } from "../app/pageReadGate";
import { CLOUD_COMPUTER_SIGN_IN_LABEL, CLOUD_MAC_NAME } from "../../../shared/cloudMac";
import { normalizeGitRemoteIdentity } from "../../../shared/crossMachineHandoff";
import { sameMachineKey } from "../../../shared/machineAddress";
import { sameRepositoryNow } from "../../state/accountProjectListStore";
import { accountReadStamp, accountScopeGeneration, isAccountReadCurrent, useAccountScope } from "../../state/accountScopedStorage";
import { useAppStore } from "../../state/appStore";
import { useAdeCloudLaneForBinding, useCloudLaneComputer } from "../../state/adeCloudLaneIndex";
import { CircleNotch, GearSix, Lightning } from "@phosphor-icons/react";
import type { CloudGitSummary, CloudGitSummaryCounts } from "../../../../../account-directory/src/cloud/contract";
import type { OpenProjectBinding } from "../../../shared/types/core";
import { savedAgoLabel } from "../../lib/adeCloudAccountRead";
import {
  restingCloudMachineKey,
  useCloudMachineWakeInFlight,
  wakeRestingCloudMachine,
  type RestingCloudMachine,
} from "../../lib/cloudMachineWake";
import { useAdeCloudLaneWake } from "../../state/adeCloudLaneWake";
import { noteCloudPersonStart } from "../../state/cloudAdsSent";
import { useCloudLanePendingPower } from "../cloudLane/cloudLanePendingPower";
import { signInCloudComputerAgain } from "../cloudLane/cloudSignInAgain";
import { COLORS } from "./laneDesignTokens";
import { BRAND } from "../../../shared/brand";

/** The most changed files the view lists; the rest is a count. */
const MAX_LISTED_FILES = 200;

type RestingLaneRow = RestingCloudMachine & {
  lane?: { id: string } | null;
  binding?: OpenProjectBinding | null;
};

type Summary = CloudGitSummary | CloudGitSummaryCounts;
type ReadState =
  | { status: "loading" }
  | { status: "ready"; summary: Summary | null }
  | { status: "failed" };

/** Read only from the account. A resting pin may lack an origin or still name a live transport. */
function useRestingLaneRead(row: RestingLaneRow, attempt: number): ReadState {
  const laneId = row.lane?.id ?? null;
  const computer = useCloudLaneComputer(laneId);
  const machineKey = restingCloudMachineKey(row)
    ?? (sameMachineKey(row.machineId, computer?.machineKey) ? computer?.machineKey : null);
  const projectOrigin = normalizeGitRemoteIdentity(useAppStore((state) => state.projectBinding?.gitOriginUrl));
  const origin = normalizeGitRemoteIdentity(row.binding?.gitOriginUrl) ?? projectOrigin ?? computer?.projectOrigin;
  const owner = useAccountScope();
  const key = JSON.stringify([
    owner, accountScopeGeneration(), row.binding?.key, machineKey, laneId, origin, projectOrigin,
    computer?.machineKey, computer?.instanceId, computer?.projectOrigin, attempt,
  ]);
  const [result, setResult] = useState<{ key: string; read: ReadState } | null>(null);

  useGatedReadEffect(({ stillShown }) => {
    let cancelled = false;
    const stamp = accountReadStamp();
    const current = () => !cancelled && isAccountReadCurrent(stamp);
    const publish = (read: ReadState) => {
      if (current()) setResult({ key, read });
    };
    const failed = { status: "failed" } as const;
    const read = async () => {
      if (!owner || stamp.scope !== owner || !machineKey || !laneId || !origin
        || (projectOrigin && !sameRepositoryNow(origin, projectOrigin))
        || (computer?.machineKey && !sameMachineKey(machineKey, computer.machineKey))
        || (computer?.projectOrigin && !sameRepositoryNow(origin, computer.projectOrigin))) {
        publish(failed);
        return;
      }
      const matches = (entry: Summary) => entry.laneId === laneId && sameMachineKey(entry.machineKey, machineKey)
        && (!entry.instanceId || !computer || entry.instanceId === computer.instanceId)
        && (!entry.projectKey || sameRepositoryNow(entry.projectKey, origin));

      const cloud = window.ade?.adeCloud;
      const answer = await cloud?.accountCall?.({ call: "gitSummary", machineKey, laneId }).catch(() => undefined);
      if (!current()) return;
      if (answer?.ok && answer.result) {
        const summary = answer.result;
        if (!matches(summary)) return publish(failed);
        // A missing project key needs confirmation from the lane's computer or overview.
        if (summary.projectKey || (computer?.projectOrigin && sameMachineKey(computer.machineKey, machineKey))) {
          return publish({ status: "ready", summary });
        }
      }
      if (!stillShown()) return;
      const overview = await cloud?.projectOverview?.({ origin });
      if (!current()) return;
      if (!overview || !sameRepositoryNow(overview.origin, origin)) return publish(failed);
      const counts = overview.git.find(matches);
      if (counts) {
        const direct = answer?.ok ? answer.result : null;
        publish({ status: "ready", summary: direct?.checkedAt === counts.checkedAt ? direct : counts });
        return;
      }
      // Only a confirmed miss is empty. An unavailable read or a mismatched lane is retryable.
      const confirmed = answer?.ok && answer.result === null
        && !overview.git.some((entry) => entry.laneId === laneId)
        && overview.lanes.some((entry) => entry.laneId === laneId && sameMachineKey(entry.machineKey, machineKey));
      publish(confirmed ? { status: "ready", summary: null } : failed);
    };
    void read().catch(() => publish(failed));
    return () => { cancelled = true; };
  }, [key]);

  return result?.key === key ? result.read : { status: "loading" };
}

/**
 * The opened lane of an ADE Cloud computer that is asleep. Reading never
 * wakes: the view shows what the account saved of the lane, and "Wake to
 * run" starts the computer. The lane opens in full once it is connected.
 */
export function RestingCloudLaneDetail({ laneName, machine, onManage }: {
  laneName: string;
  machine: RestingLaneRow;
  /** Size, free and delete: account actions that need no wake. */
  onManage?: () => void;
}) {
  const pin = machine.binding ?? null;
  const laneWake = useAdeCloudLaneWake(pin);
  // A DAEX Cloud Mac stops and starts; it never sleeps.
  const lane = useAdeCloudLaneForBinding(pin);
  const mac = lane?.os === "mac";
  const noun = mac ? CLOUD_MAC_NAME : `${BRAND.CLOUD_NAME} computer`;
  const listWaking = useCloudMachineWakeInFlight(restingCloudMachineKey(machine));
  // From the press to the wake's start: the person's proof goes first (at most 1.5 s).
  const [pressed, setPressed] = useState(false);
  const signedOutId = lane?.signedOut ? lane.instanceId : null;
  const signingIn = useCloudLanePendingPower(signedOutId) === "waking";
  const waking = pressed || laneWake.state === "waking" || listWaking || signingIn;
  const [attempt, setAttempt] = useState(0);
  const read = useRestingLaneRead(machine, attempt);
  // The person's own Wake to run (Start to run): Pricing v3 counts it as use.
  const wake = async () => {
    if (signedOutId) {
      await signInCloudComputerAgain(signedOutId, `your ${noun}`);
      return;
    }
    setPressed(true);
    try {
      await noteCloudPersonStart(lane?.instanceId).catch(() => undefined);
      if (!laneWake.wake()) wakeRestingCloudMachine({ ...machine, machineName: `your ${noun}` });
    } finally {
      setPressed(false);
    }
  };

  const summary = read.status === "ready" ? read.summary : null;
  const files = summary && "changed" in summary ? summary.changed : [];
  const count = summary && "changedCount" in summary ? summary.changedCount : files.length;
  const checked = summary ? savedAgoLabel(summary.checkedAt, "Checked") : null;
  const listed = files.slice(0, MAX_LISTED_FILES);
  const retry = (
    <button
      type="button"
      className="rounded-md border border-border/60 px-2 py-1 text-fg/85 hover:bg-fg/[0.05]"
      onClick={() => setAttempt((value) => value + 1)}
    >
      Retry
    </button>
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="lane-detail-cloud-resting">
      <div
        className="flex shrink-0 items-start justify-between gap-3 px-4 py-3"
        style={{ borderBottom: `1px solid ${COLORS.borderMuted}` }}
      >
        <div className="min-w-0">
          <div className="truncate text-[13px] font-medium" style={{ color: COLORS.textPrimary }}>{laneName}</div>
          <div className="mt-0.5 text-[12px]" style={{ color: COLORS.textMuted }}>
            {signingIn
              ? `Signing in your ${noun}. This takes a few minutes.`
              : waking
              ? `${mac ? "Starting" : "Waking"} your ${noun}. The lane opens when it is connected.`
              : signedOutId
                ? `Your ${noun} is signed out of ${BRAND.NAME}. This is the lane as it was last saved.`
                : `Your ${noun} is ${mac ? "stopped" : "asleep"}. This is the lane as it was last saved.`}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {onManage ? (
            <button
              type="button"
              className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-border/60 px-2.5 py-1 text-[12px] text-fg/85 hover:bg-fg/[0.05]"
              onClick={onManage}
              data-testid="lane-detail-cloud-manage"
            >
              <GearSix size={12} />
              Manage
            </button>
          ) : null}
          <button
            type="button"
            className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-border/60 px-2.5 py-1 text-[12px] text-fg/85 hover:bg-fg/[0.05] disabled:opacity-60"
            disabled={waking}
            onClick={() => void wake()}
            data-testid="lane-detail-cloud-wake"
          >
            {waking ? <CircleNotch size={12} className="animate-spin" /> : <Lightning size={12} />}
            {signingIn ? "Signing in…" : waking ? (mac ? "Starting…" : "Waking…") : signedOutId ? CLOUD_COMPUTER_SIGN_IN_LABEL : mac ? "Start to run" : "Wake to run"}
          </button>
        </div>
      </div>

      {laneWake.state === "failed" && laneWake.message ? (
        <div className="shrink-0 px-4 pt-2 text-[12px]" style={{ color: COLORS.danger }} role="alert">
          {laneWake.message}
        </div>
      ) : null}

      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
        {read.status === "loading" ? (
          <div className="inline-flex items-center gap-1.5 text-[12px]" style={{ color: COLORS.textMuted }}>
            <CircleNotch size={12} className="animate-spin" />
            Reading the lane from your {BRAND.NAME} account…
          </div>
        ) : read.status === "failed" ? (
          <div className="flex items-center gap-2 text-[12px]" style={{ color: COLORS.textMuted }} role="alert">
            {BRAND.NAME} couldn’t read the saved Git state for this lane.
            {retry}
          </div>
        ) : (
          <>
            {summary ? (
              <div className="mb-3 flex flex-col gap-0.5 text-[12px]" data-testid="lane-detail-cloud-git">
                <div style={{ color: COLORS.textPrimary }}>
                  {summary.branch ?? "No branch"}
                  {summary.upstream ? (
                    <span style={{ color: COLORS.textMuted }}>
                      {summary.ahead > 0 || summary.behind > 0
                        ? `, ${summary.ahead} ahead and ${summary.behind} behind ${summary.upstream}`
                        : `, up to date with ${summary.upstream}`}
                    </span>
                  ) : (
                    <span style={{ color: COLORS.textMuted }}>, not pushed</span>
                  )}
                </div>
                {checked ? <div style={{ color: COLORS.textDim }}>{checked}</div> : null}
              </div>
            ) : (
              <div className="mb-3 text-[12px]" style={{ color: COLORS.textMuted }}>
                {BRAND.CLOUD_NAME} has no saved Git state for this lane yet.
              </div>
            )}
            {summary ? (
              count === 0 ? (
                <div className="text-[12px]" style={{ color: COLORS.textMuted }}>
                  {summary.dirty || summary.truncated ? "Some changes weren’t saved in this summary." : "No uncommitted changes."}
                </div>
              ) : (
                <div className="flex flex-col" data-testid="lane-detail-cloud-files">
                  <div className="mb-1 text-[12px] font-medium" style={{ color: COLORS.textSecondary }}>
                    {summary.truncated ? "At least " : ""}{count === 1 ? "1 changed file" : `${count} changed files`}
                  </div>
                  {listed.map((file) => (
                    <div key={file.path} className="flex items-center gap-2 py-0.5 text-[12px]">
                      <span className="w-3 shrink-0 text-center" style={{ color: COLORS.textDim }}>{file.status[0] ?? "?"}</span>
                      <span className="min-w-0 flex-1 truncate" style={{ color: COLORS.textPrimary }} title={file.path}>{file.path}</span>
                      {file.added ? <span style={{ color: COLORS.success }}>+{file.added}</span> : null}
                      {file.removed ? <span style={{ color: COLORS.danger }}>−{file.removed}</span> : null}
                    </div>
                  ))}
                  {"changedCount" in summary ? (
                    <div className="flex items-center gap-2 text-[12px]" style={{ color: COLORS.textMuted }}>
                      Couldn’t read the saved file list. {retry}
                    </div>
                  ) : count > listed.length || summary.truncated ? (
                    <div className="pt-1 text-[12px]" style={{ color: COLORS.textDim }}>
                      {summary.truncated ? "More changes." : `${count - listed.length} more.`} {mac ? "Start the Mac" : "Wake the computer"} to see all of them.
                    </div>
                  ) : null}
                </div>
              )
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}
