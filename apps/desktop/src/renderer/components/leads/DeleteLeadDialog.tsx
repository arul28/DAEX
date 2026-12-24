import React, { useCallback, useEffect, useMemo, useState } from "react";
import { CaretDown, CaretRight, Cloud, GitBranch, Trash, Warning } from "@phosphor-icons/react";
import type { CloudLaneWorkState } from "../../../shared/cloudLaneLife";
import { laneDisplayName } from "../../../shared/laneDisplayName";
import type { LaneSummary, OpenProjectBinding, TerminalSessionSummary } from "../../../shared/types";
import { plainErrorText } from "../../lib/plainError";
import { primarySessionLabel } from "../../lib/sessions";
import { useAdeCloudLaneComputers, type AdeCloudLaneComputer } from "../../state/adeCloudLaneIndex";
import { useAppStore, useRootAppStore } from "../../state/appStore";
import { showToast } from "../app/toast/toastStore";
import { withChatPin } from "../chat/chatMachinePin";
import {
  cloudLaneComputerOfLane,
  cloudLaneWorkState,
  deleteCloudLane,
} from "../cloudLane/cloudLaneActions";
import { sleepLaneComputer } from "../cloudLane/CloudLaneHeaderButton";
import { boundMachineLanePrs, lanePrsForMachine, useLanePrsByLaneId } from "../terminals/useLanePrs";
import { setChatSpawnKind } from "../terminals/sessionLifecycleActions";
import { Dialog } from "../ui/dialog";
import { cn } from "../ui/cn";
import { LeadAvatar } from "./LeadAvatar";
import { collectLeadManagedChildren, type LeadManagedChildEntry } from "./leadApi";

type DeleteLeadPreset = "cleanup_finished" | "keep_in_work" | "individual";

type LocalChildAction = "delete_lane" | "archive_lane" | "release";
type PrimaryChildAction = "release" | "delete_chat";
type CloudChildAction = "delete_cloud" | "sleep_cloud" | "release";
type ManagedChildAction = LocalChildAction | PrimaryChildAction | CloudChildAction;

type ManagedLaneRowModel = {
  key: string;
  entry: LeadManagedChildEntry;
  laneName: string;
  isPrimary: boolean;
  isDirty: boolean;
  isMerged: boolean;
  cloud: {
    instanceId: string;
    computer: AdeCloudLaneComputer | null;
    awake: boolean;
  } | null;
};

function defaultActionForRow(
  row: ManagedLaneRowModel,
  preset: DeleteLeadPreset,
  cloudState?: CloudLaneWorkState | null,
): ManagedChildAction {
  if (preset === "keep_in_work") return "release";
  // Safety-first: never pre-select destructive cleanup for primary lanes, dirty
  // lanes, or DAEX Cloud computers (and never lose unpushed Cloud work).
  if (row.isPrimary) return "release";
  if (row.cloud) return "release";
  if (row.isDirty || cloudState?.unpushed) return "release";
  if (row.isMerged || !row.isDirty) return "delete_lane";
  return "release";
}

export type DeleteLeadDialogProps = {
  open: boolean;
  session: TerminalSessionSummary;
  binding?: OpenProjectBinding | null;
  localSessions: readonly TerminalSessionSummary[];
  localLanes: readonly LaneSummary[];
  onClose: () => void;
  /** Deletes the Lead chat itself (without showing a second confirm dialog). */
  onExecuteDeleteLeadChat: (session: TerminalSessionSummary, binding?: OpenProjectBinding | null) => Promise<void>;
};

export function DeleteLeadDialog({
  open,
  session,
  binding = null,
  localSessions,
  localLanes,
  onClose,
  onExecuteDeleteLeadChat,
}: DeleteLeadDialogProps) {
  const title = primarySessionLabel(session);
  const projectBinding = useAppStore((s) => s.projectBinding);
  const crossMachineSlices = useRootAppStore((s) => s.crossMachineLanesByMachineId);
  const { computers: cloudComputers } = useAdeCloudLaneComputers();
  const prsByLaneId = useLanePrsByLaneId();

  const managedEntries = useMemo(
    () =>
      collectLeadManagedChildren({
        leadSessionId: session.id,
        localSessions,
        localLanes,
        localBinding: binding ?? projectBinding ?? null,
        crossMachineSlices,
      }),
    [binding, crossMachineSlices, localLanes, localSessions, projectBinding, session.id],
  );

  const rows = useMemo<ManagedLaneRowModel[]>(() => {
    const byLane = new Map<string, ManagedLaneRowModel>();
    for (const entry of managedEntries) {
      const laneId = entry.session.laneId;
      const laneKey = `${entry.machineId ?? "local"}:${laneId}:${entry.session.id}`;
      const lane = entry.lane;
      const laneName = lane ? laneDisplayName(lane) : entry.session.laneName || primarySessionLabel(entry.session);
      const isPrimary = lane?.laneType === "primary";
      const isDirty = Boolean(lane?.status?.dirty);
      const lanePrs = entry.machineId
        ? lanePrsForMachine(prsByLaneId, entry.machineId, laneId)
        : boundMachineLanePrs(prsByLaneId, laneId);
      const isMerged = lanePrs.some((pr) => pr.state === "merged");
      const cloudRef = cloudLaneComputerOfLane(entry.binding, laneId, cloudComputers);
      const cloudComputer = cloudRef
        ? cloudComputers.find((c) => c.instanceId === cloudRef.instanceId) ?? null
        : null;
      const cloud = cloudRef
        ? {
            instanceId: cloudRef.instanceId,
            computer: cloudComputer,
            awake: cloudComputer?.state === "running",
          }
        : null;
      byLane.set(laneKey, {
        key: laneKey,
        entry,
        laneName,
        isPrimary,
        isDirty,
        isMerged,
        cloud,
      });
    }
    return [...byLane.values()];
  }, [cloudComputers, managedEntries, prsByLaneId]);

  const [preset, setPreset] = useState<DeleteLeadPreset>("cleanup_finished");
  const [showIndividual, setShowIndividual] = useState(false);
  const [actionsByKey, setActionsByKey] = useState<Record<string, ManagedChildAction>>({});
  const [cloudWorkStates, setCloudWorkStates] = useState<Record<string, CloudLaneWorkState | null>>({});
  const [executing, setExecuting] = useState(false);
  const [progressText, setProgressText] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);

  // Query resting work state for any DAEX Cloud lanes (never wakes!).
  useEffect(() => {
    if (!open) return;
    const cloudIds = [...new Set(rows.map((r) => r.cloud?.instanceId).filter((id): id is string => Boolean(id)))];
    if (cloudIds.length === 0) return;
    let cancelled = false;
    for (const instanceId of cloudIds) {
      void cloudLaneWorkState(instanceId, { wake: false })
        .then((state) => {
          if (!cancelled) {
            setCloudWorkStates((prev) => ({ ...prev, [instanceId]: state }));
          }
        })
        .catch(() => {
          if (!cancelled) {
            setCloudWorkStates((prev) => ({ ...prev, [instanceId]: null }));
          }
        });
    }
    return () => {
      cancelled = true;
    };
  }, [open, rows]);

  // Seed default actions when preset or row list changes.
  useEffect(() => {
    if (!open) return;
    if (preset === "individual") {
      setShowIndividual(true);
      return;
    }
    const next: Record<string, ManagedChildAction> = {};
    for (const row of rows) {
      const workState = row.cloud ? cloudWorkStates[row.cloud.instanceId] ?? null : null;
      next[row.key] = defaultActionForRow(row, preset, workState);
    }
    setActionsByKey(next);
  }, [cloudWorkStates, open, preset, rows]);

  const effectiveActionFor = useCallback(
    (row: ManagedLaneRowModel): ManagedChildAction => {
      return actionsByKey[row.key] ?? defaultActionForRow(row, preset, row.cloud ? cloudWorkStates[row.cloud.instanceId] : null);
    },
    [actionsByKey, cloudWorkStates, preset],
  );

  const setRowAction = (rowKey: string, action: ManagedChildAction) => {
    setPreset("individual");
    setShowIndividual(true);
    setActionsByKey((prev) => ({ ...prev, [rowKey]: action }));
  };

  const handleConfirm = async () => {
    if (executing) return;
    setExecuting(true);
    setErrorText(null);
    const failures: string[] = [];
    const deletedLaneKeys = new Set<string>();

    try {
      for (let i = 0; i < rows.length; i += 1) {
        const row = rows[i]!;
        const action = effectiveActionFor(row);
        const child = row.entry.session;
        const childPin = row.entry.binding ?? null;
        const laneDedupKey = `${childPin?.key ?? "local"}:${child.laneId}`;

        setProgressText(`Processing ${row.laneName} (${i + 1}/${rows.length})…`);

        try {
          if (action === "release") {
            await setChatSpawnKind(child, "peer", childPin, title);
          } else if (action === "delete_chat") {
            await withChatPin(childPin, (pin) =>
              window.ade.agentChat.delete({ sessionId: child.id }, pin),
            );
          } else if (action === "archive_lane") {
            if (!deletedLaneKeys.has(laneDedupKey)) {
              deletedLaneKeys.add(laneDedupKey);
              await withChatPin(childPin, (pin) =>
                window.ade.lanes.archive({ laneId: child.laneId }, pin),
              );
            }
          } else if (action === "delete_lane") {
            if (!deletedLaneKeys.has(laneDedupKey)) {
              deletedLaneKeys.add(laneDedupKey);
              await withChatPin(childPin, (pin) =>
                window.ade.lanes.delete({ laneId: child.laneId, deleteBranch: false }, pin),
              );
            }
          } else if (action === "delete_cloud" && row.cloud) {
            if (!deletedLaneKeys.has(row.cloud.instanceId)) {
              deletedLaneKeys.add(row.cloud.instanceId);
              const res = await deleteCloudLane(row.cloud.instanceId, { skipCheck: true });
              if (!res.ok) throw new Error(res.message || "Couldn't delete Cloud computer.");
            }
          } else if (action === "sleep_cloud" && row.cloud) {
            await setChatSpawnKind(child, "peer", childPin, title);
            if (row.cloud.awake) {
              await sleepLaneComputer(
                row.cloud.instanceId,
                row.laneName,
                child.status === "running" ? 1 : 0,
                "chats",
                row.cloud.computer?.os === "mac",
              );
            }
          }
        } catch (err) {
          failures.push(`${row.laneName}: ${plainErrorText(err, "action failed")}`);
        }
      }

      setProgressText("Deleting Lead chat…");
      await onExecuteDeleteLeadChat(session, binding);

      if (failures.length > 0) {
        showToast({
          title: "Lead deleted with some lane errors",
          message: failures[0],
          tone: "warning",
        });
      }
      onClose();
    } catch (err) {
      setErrorText(plainErrorText(err, "Couldn't delete Lead."));
      setExecuting(false);
      setProgressText(null);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !executing) onClose();
      }}
      title={`Delete Lead "${title}"?`}
      description={
        rows.length > 0
          ? `This Lead manages ${rows.length} ${rows.length === 1 ? "thread" : "threads"}. Choose what happens to them.`
          : "Delete this Lead chat."
      }
      icon={session.lead ? <LeadAvatar lead={session.lead} seed={title} size={24} /> : <Trash size={16} weight="duotone" />}
      tone="error"
      size="md"
      dismissible={!executing}
      testId="delete-lead-dialog"
      actions={[
        {
          label: executing ? (progressText ?? "Deleting…") : "Delete Lead",
          onClick: () => void handleConfirm(),
          disabled: executing,
          busy: executing,
          variant: "solid",
        },
        {
          label: "Cancel",
          onClick: onClose,
          disabled: executing,
          variant: "secondary",
        },
      ]}
    >
      <div className="space-y-3">
        {rows.length > 0 ? (
          <>
            {/* Preset choices */}
            <div className="space-y-1.5" role="radiogroup" aria-label="Cleanup option">
              {([
                {
                  id: "cleanup_finished" as const,
                  title: "Delete Lead & clean up finished lanes",
                  hint: "Deletes merged/clean lanes. Dirty lanes, main checkout, and DAEX Cloud computers are kept safely.",
                },
                {
                  id: "keep_in_work" as const,
                  title: "Delete Lead & keep lanes in Work",
                  hint: "Releases every managed thread back to the normal Work sidebar.",
                },
                {
                  id: "individual" as const,
                  title: "Manage individually",
                  hint: "Pick an action per lane or Cloud computer below.",
                },
              ]).map((option) => {
                const selected = preset === option.id;
                return (
                  <button
                    key={option.id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    disabled={executing}
                    data-testid={`delete-lead-preset-${option.id}`}
                    onClick={() => {
                      setPreset(option.id);
                      if (option.id === "individual") setShowIndividual(true);
                    }}
                    className={cn(
                      "flex w-full items-start gap-2.5 rounded-lg border px-3 py-2 text-left transition-colors",
                      selected
                        ? "border-[var(--color-accent)]/60 bg-[color-mix(in_srgb,var(--color-accent)_8%,transparent)]"
                        : "border-fg/[0.08] bg-fg/[0.02] hover:bg-fg/[0.04]",
                    )}
                  >
                    <span
                      aria-hidden
                      className={cn(
                        "mt-0.5 flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full border",
                        selected ? "border-[var(--color-accent)]" : "border-fg/30",
                      )}
                    >
                      {selected ? <span className="h-1.5 w-1.5 rounded-full bg-[var(--color-accent)]" /> : null}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block text-[12px] font-medium text-fg">{option.title}</span>
                      <span className="mt-0.5 block text-[10.5px] leading-snug text-muted-fg/75">{option.hint}</span>
                    </span>
                  </button>
                );
              })}
            </div>

            {/* Expandable / per-row list */}
            <div className="rounded-lg border border-fg/[0.08] bg-fg/[0.02]">
              <button
                type="button"
                onClick={() => setShowIndividual((v) => !v)}
                aria-expanded={showIndividual}
                className="flex w-full items-center justify-between px-3 py-2 text-left text-[11px] font-medium text-fg/80 hover:text-fg"
              >
                <span className="inline-flex items-center gap-1.5">
                  {showIndividual ? <CaretDown size={11} weight="bold" /> : <CaretRight size={11} weight="bold" />}
                  Managed lanes ({rows.length})
                </span>
                <span className="text-[10px] text-muted-fg/65">
                  {showIndividual ? "Hide details" : "Inspect & customize"}
                </span>
              </button>

              {showIndividual ? (
                <div className="max-h-[240px] divide-y divide-fg/[0.06] overflow-y-auto border-t border-fg/[0.06]">
                  {rows.map((row) => {
                    const action = effectiveActionFor(row);
                    const cloudState = row.cloud ? cloudWorkStates[row.cloud.instanceId] : null;
                    const cloudUnpushed = cloudState?.unpushed === true || cloudState?.unpushed === null;
                    return (
                      <div key={row.key} className="flex items-center gap-2 px-3 py-2">
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            {row.cloud ? (
                              <Cloud size={12} weight="fill" className="shrink-0 text-violet-300" aria-hidden />
                            ) : (
                              <GitBranch size={12} className="shrink-0 text-muted-fg/65" aria-hidden />
                            )}
                            <span className="truncate text-[11.5px] font-medium text-fg" title={row.laneName}>
                              {row.laneName}
                            </span>
                          </div>
                          <div className="mt-1 flex flex-wrap items-center gap-1">
                            {row.isPrimary ? (
                              <span className="kit-tag">Primary — kept</span>
                            ) : null}
                            {row.cloud ? (
                              <span className="kit-tag" data-tone={row.cloud.awake ? "accent" : undefined}>
                                {row.cloud.awake ? "Cloud · Awake" : "Cloud · Asleep"}
                              </span>
                            ) : null}
                            {row.cloud && cloudUnpushed ? (
                              <span className="kit-tag" data-tone="warn">
                                <Warning size={10} weight="bold" className="mr-0.5 inline" />
                                Unpushed work
                              </span>
                            ) : null}
                            {!row.cloud && !row.isPrimary && row.isMerged ? (
                              <span className="kit-tag" data-tone="ok">Merged</span>
                            ) : null}
                            {!row.cloud && row.isDirty ? (
                              <span className="kit-tag" data-tone="warn">Uncommitted changes</span>
                            ) : !row.cloud && !row.isPrimary && !row.isMerged ? (
                              <span className="kit-tag">Clean</span>
                            ) : null}
                          </div>
                        </div>

                        <select
                          aria-label={`Action for ${row.laneName}`}
                          value={action}
                          disabled={executing}
                          onChange={(event) => setRowAction(row.key, event.target.value as ManagedChildAction)}
                          className="kit-input shrink-0 text-[11px]"
                          data-size="sm"
                        >
                          {row.cloud ? (
                            <>
                              <option value="release">Keep (Release to Work)</option>
                              {row.cloud.awake ? <option value="sleep_cloud">Put Cloud to sleep</option> : null}
                              <option value="delete_cloud">Delete Cloud computer</option>
                            </>
                          ) : row.isPrimary ? (
                            <>
                              <option value="release">Release to Work</option>
                              <option value="delete_chat">Delete chat only</option>
                            </>
                          ) : (
                            <>
                              <option value="delete_lane">Delete lane</option>
                              <option value="archive_lane">Archive lane</option>
                              <option value="release">Release to Work</option>
                            </>
                          )}
                        </select>
                      </div>
                    );
                  })}
                </div>
              ) : null}
            </div>
          </>
        ) : null}

        {errorText ? (
          <div role="alert" className="rounded-lg border border-rose-400/30 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-200">
            {errorText}
          </div>
        ) : null}
      </div>
    </Dialog>
  );
}
