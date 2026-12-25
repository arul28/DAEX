import React, { useMemo, useRef, useState } from "react";
import { CaretDown, CaretRight, Cloud, GitBranch, Trash } from "@phosphor-icons/react";
import { BRAND } from "../../../shared/brand";
import { withBorrowedLead } from "../../../shared/cloudRunnerDeleteWords";
import { unwrapParentSessionId } from "../../../shared/sessionSpawnNesting";
import type { LaneSummary, OpenProjectBinding, TerminalSessionSummary } from "../../../shared/types";
import { plainErrorText } from "../../lib/plainError";
import { listSessionsCached } from "../../lib/sessionListCache";
import { primarySessionLabel } from "../../lib/sessions";
import { useAdeCloudLaneComputers } from "../../state/adeCloudLaneIndex";
import { useAppStore, useRootAppStore } from "../../state/appStore";
import { cloudComputerGone, cloudMachineKeyAtRest } from "../../state/cloudSavedChatsSync";
import { showToast } from "../app/toast/toastStore";
import { withChatPin } from "../chat/chatMachinePin";
import { cloudLanePendingPower, holdCloudLanePendingPower } from "../cloudLane/cloudLanePendingPower";
import { borrowedRunnersWarningForLead, useReadBorrowers } from "../cloudLane/cloudRunnerDeleteNotice";
import { deleteCloudLaneWithCheck } from "../cloudLane/deleteCloudLane";
import { callCloudMachineAction } from "../remoteTargets/useCloudBoxActions";
import { refreshCloudMachines } from "../remoteTargets/useCloudMachines";
import { deleteChatOrThrow, releaseChatFromParentOrThrow } from "../terminals/sessionLifecycleActions";
import { useLanePrsByLaneId } from "../terminals/useLanePrs";
import { Dialog } from "../ui/dialog";
import { Banner } from "../ui/notice/Banner";
import { cn } from "../ui/cn";
import { LeadAvatar } from "./LeadAvatar";
import {
  buildLeadCleanupRows,
  laneIsFinished,
  leadCleanupActions,
  useLeadCloudChecks,
  useLeadLaneChecks,
  type LeadCleanupAction,
  type LeadCleanupRow,
  type LeadCloudCheck,
  type LeadLaneCheck,
} from "./deleteLeadPlan";
import { collectLeadManagedChildren } from "./leadApi";

type DeleteLeadPreset = "cleanup_finished" | "keep_in_work" | "individual";

const PRESETS: readonly { id: DeleteLeadPreset; title: string; hint: string }[] = [
  {
    id: "cleanup_finished",
    title: "Delete Lead & clean up finished lanes",
    hint: `Deletes lanes that are merged, clean and used only by this Lead. Everything else stays, with every ${BRAND.CLOUD_NAME} lane.`,
  },
  {
    id: "keep_in_work",
    title: "Delete Lead & keep every lane",
    hint: "Its threads go back to the normal Work sidebar.",
  },
  {
    id: "individual",
    title: "Choose for each lane",
    hint: "Pick what happens to each lane or Cloud computer below.",
  },
];

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function actionLabel(action: LeadCleanupAction, row: LeadCleanupRow): string {
  switch (action) {
    case "release":
      return row.kind === "cloud" ? "Keep computer" : "Keep in Work";
    case "delete_chats":
      return row.threads.length === 1 ? "Delete chat only" : "Delete chats only";
    case "archive_lane":
      return "Archive lane";
    case "delete_lane":
      return "Delete lane";
    case "sleep_cloud":
      return "Put to sleep";
    case "delete_cloud":
      return "Delete Cloud computer";
  }
}

type RowTag = { text: string; tone?: "ok" | "warn" | "accent" };

function rowTags(
  row: LeadCleanupRow,
  action: LeadCleanupAction,
  laneCheck: LeadLaneCheck | undefined,
  cloudCheck: LeadCloudCheck | undefined,
): RowTag[] {
  if (row.kind === "main_checkout") return action === "delete_chats" ? [] : [{ text: "Main checkout — kept" }];
  if (row.kind === "lead_lane") return action === "delete_chats" ? [] : [{ text: "This Lead's own lane — kept" }];
  if (row.kind === "unknown") return [{ text: "Lane not loaded — kept" }];
  if (row.cloud) {
    const work: RowTag | null = cloudCheck === undefined || cloudCheck === "checking"
      ? { text: "Checking…" }
      : cloudCheck === "failed" || cloudCheck.unpushed == null
        ? { text: "Couldn't check for unpushed work", tone: "warn" }
        : cloudCheck.unpushed ? { text: "Unpushed work", tone: "warn" } : null;
    return [
      row.cloud.awake ? { text: "Cloud · Awake", tone: "accent" } : { text: "Cloud · Asleep" },
      ...(work ? [work] : []),
    ];
  }
  const tags: RowTag[] = [
    ...(row.isMerged ? [{ text: "Merged", tone: "ok" as const }] : []),
    row.isDirty ? { text: "Uncommitted changes", tone: "warn" } : { text: "Clean" },
  ];
  if (laneCheck?.state === "failed") tags.push({ text: "Couldn't check its chats", tone: "warn" });
  else if (laneCheck?.state !== "known") tags.push({ text: "Checking…" });
  else {
    if (laneCheck.running > 0) tags.push({ text: `${plural(laneCheck.running, "chat")} running`, tone: "warn" });
    if (laneCheck.outsiders > 0) tags.push({ text: plural(laneCheck.outsiders, "other chat"), tone: "warn" });
  }
  return tags;
}

/** The person picked this in the dialog, so it goes without the question the lane's own moon button asks. */
async function sleepCloudComputer(instanceId: string): Promise<void> {
  if (cloudLanePendingPower(instanceId) === "stopping") return;
  const hold = holdCloudLanePendingPower(instanceId, "stopping");
  if (!hold) throw new Error("Its computer is busy. Try again in a moment.");
  const result = await callCloudMachineAction({ instanceId, action: "sleep" });
  if (result?.ok) hold.answered();
  else hold.release();
  void refreshCloudMachines();
  if (!result?.ok) throw new Error(result?.message || `This window can't reach ${BRAND.CLOUD_NAME}.`);
}

type DeleteLeadDialogProps = {
  session: TerminalSessionSummary;
  /** The machine the Lead runs on. */
  binding: OpenProjectBinding | null;
  localSessions: readonly TerminalSessionSummary[];
  localLanes: readonly LaneSummary[];
  onClose: () => void;
  /** Deletes the Lead chat itself, with no question of its own. Throws when it could not. */
  onDeleteLeadChat: (
    session: TerminalSessionSummary,
    binding: OpenProjectBinding | null,
    options: { keepSubagents: boolean },
  ) => Promise<void>;
};

export function DeleteLeadDialog({
  session,
  binding,
  localSessions,
  localLanes,
  onClose,
  onDeleteLeadChat,
}: DeleteLeadDialogProps) {
  const title = primarySessionLabel(session);
  const projectBinding = useAppStore((s) => s.projectBinding);
  const crossMachineSlices = useRootAppStore((s) => s.crossMachineLanesByMachineId);
  const { computers: cloudComputers } = useAdeCloudLaneComputers();
  const prsByLaneId = useLanePrsByLaneId();

  const liveRows = useMemo(() => buildLeadCleanupRows({
    leadLaneId: session.laneId,
    children: collectLeadManagedChildren({
      leadSessionId: session.id,
      localSessions,
      localLanes,
      localBinding: projectBinding ?? null,
      crossMachineSlices,
    }),
    cloudComputers,
    prsByLaneId,
  }), [cloudComputers, crossMachineSlices, localLanes, localSessions, prsByLaneId, projectBinding, session.id, session.laneId]);

  const laneChecks = useLeadLaneChecks(session.id, liveRows);
  const cloudChecks = useLeadCloudChecks(liveRows);

  const [preset, setPreset] = useState<DeleteLeadPreset>("cleanup_finished");
  /** What "Choose for each lane" starts from. */
  const [basePreset, setBasePreset] = useState<Exclude<DeleteLeadPreset, "individual">>("cleanup_finished");
  const [chosen, setChosen] = useState<Readonly<Record<string, LeadCleanupAction>>>({});
  const [showRows, setShowRows] = useState(false);
  /** The rows as confirmed (and any rows still pending/failed after a partial failure). */
  const [runningRows, setRunningRows] = useState<readonly LeadCleanupRow[] | null>(null);
  const [executing, setExecuting] = useState(false);
  const executingRef = useRef(false);
  const [progressText, setProgressText] = useState<string | null>(null);
  const [failures, setFailures] = useState<readonly string[]>([]);
  /** Rows whose full action already succeeded: never re-added from a lagging live store. */
  const completedRowKeysRef = useRef(new Set<string>());
  /** Threads already released/deleted before a later step failed: Retry skips them. */
  const releasedThreadIdsRef = useRef(new Set<string>());
  const deletedThreadIdsRef = useRef(new Set<string>());
  const handledThreadIdsRef = useRef(new Set<string>());

  const rows = runningRows ?? liveRows;
  const threadCount = rows.reduce((count, row) => count + row.threads.length, 0);
  const cloudRowCount = rows.filter((row) => row.cloud != null).length;
  const laneRowCount = rows.length - cloudRowCount;
  const summaryCountsText = [
    ...(laneRowCount > 0 ? [plural(laneRowCount, "lane")] : []),
    ...(cloudRowCount > 0 ? [plural(cloudRowCount, "Cloud computer")] : []),
    plural(threadCount, "chat"),
  ].join(", ");

  const actionFor = (row: LeadCleanupRow): LeadCleanupAction => {
    const picked = chosen[row.key];
    if (picked && leadCleanupActions(row).includes(picked)) return picked;
    return basePreset === "cleanup_finished" && laneIsFinished(row, laneChecks[row.key]) ? "delete_lane" : "release";
  };
  const awakeKept = rows.filter((row) => row.cloud?.awake && ["release", "delete_chats"].includes(actionFor(row))).length;

  const rowsGoing = (...actions: LeadCleanupAction[]) => rows.filter((row) => actions.includes(actionFor(row)));
  useReadBorrowers([binding ?? projectBinding, ...rows.map((row) => row.binding)]);
  const cloudGoing = new Set(rowsGoing("delete_cloud").map((row) => row.cloud?.instanceId));
  const borrowedWarning = borrowedRunnersWarningForLead(session.id, {
    chatIds: rowsGoing("delete_chats").flatMap((row) => row.threads.map((thread) => thread.id)),
    laneIds: rowsGoing("delete_lane", "delete_cloud").map((row) => row.laneId),
    machineKeys: cloudComputers.filter((computer) => cloudGoing.has(computer.instanceId)).flatMap((computer) => computer.machineKey ?? []),
    keepsThreads: !cloudComputerGone(binding ?? projectBinding ?? null),
  }, localSessions);

  const pickPreset = (next: DeleteLeadPreset) => {
    setPreset(next);
    if (next === "individual") {
      setShowRows(true);
      return;
    }
    setBasePreset(next);
    setChosen({});
  };

  const releaseThreads = async (row: LeadCleanupRow) => {
    for (const thread of row.threads) {
      if (releasedThreadIdsRef.current.has(thread.id) || deletedThreadIdsRef.current.has(thread.id)) continue;
      // A sleeping computer of its own keeps its chats as they are, and nothing
      // here deletes them: waking it to say so could use credits.
      const rests = row.binding != null && cloudMachineKeyAtRest(row.binding) != null;
      if (rests && row.binding?.key !== (binding ?? projectBinding)?.key) continue;
      await releaseChatFromParentOrThrow(thread.id, row.binding);
      releasedThreadIdsRef.current.add(thread.id);
    }
  };

  const runRow = async (row: LeadCleanupRow, action: LeadCleanupAction) => {
    switch (action) {
      case "release":
        await releaseThreads(row);
        return;
      case "delete_chats":
        for (const thread of row.threads) {
          if (deletedThreadIdsRef.current.has(thread.id)) continue;
          await deleteChatOrThrow(thread.id, row.binding, { permanent: cloudComputerGone(row.binding) });
          deletedThreadIdsRef.current.add(thread.id);
        }
        return;
      case "archive_lane":
        await releaseThreads(row);
        await withChatPin(row.binding, (pin) => window.ade.lanes.archive({ laneId: row.laneId }, pin));
        return;
      case "delete_lane":
        await withChatPin(row.binding, (pin) => window.ade.lanes.delete({ laneId: row.laneId, deleteBranch: false }, pin));
        return;
      case "sleep_cloud":
        await releaseThreads(row);
        if (row.cloud?.awake) await sleepCloudComputer(row.cloud.instanceId);
        return;
      case "delete_cloud": {
        if (!row.cloud) return;
        // It asks again only about work that is not on GitHub, or that it could not check.
        const deleted = await deleteCloudLaneWithCheck({
          instanceId: row.cloud.instanceId,
          laneName: row.laneName,
          askFirst: false,
        });
        if (!deleted) throw new Error("its Cloud computer was not deleted");
      }
    }
  };

  /** Archived and long settled threads are in no list here, but they are still attached to the Lead. */
  const releaseUnlistedThreads = async (listed: ReadonlySet<string>) => {
    const pin = binding ?? projectBinding ?? null;
    if (!pin || cloudComputerGone(pin)) return;
    if (cloudMachineKeyAtRest(pin)) return;
    const all = await listSessionsCached({ limit: null }, { force: true }, pin);
    for (const thread of all) {
      if (thread.spawnKind !== "subagent" || listed.has(thread.id)) continue;
      if (unwrapParentSessionId(thread.orchestrationParentSessionId) !== session.id) continue;
      await releaseChatFromParentOrThrow(thread.id, pin);
    }
  };

  const handleConfirm = async () => {
    if (executingRef.current) return;
    executingRef.current = true;
    setExecuting(true);
    try {
      const baseRows = runningRows ?? liveRows;
      const baseKeys = new Set(baseRows.map((row) => row.key));
      const mergedRows = runningRows
        ? [
            ...runningRows,
            ...liveRows.filter((row) => !baseKeys.has(row.key) && !completedRowKeysRef.current.has(row.key)),
          ]
        : liveRows;
      const plan = mergedRows
        .filter((row) => !completedRowKeysRef.current.has(row.key))
        .map((row) => ({ row, action: actionFor(row) }));

      const leadPin = binding ?? projectBinding ?? null;
      const gone = cloudComputerGone(leadPin);
      const keptOnGone = gone && plan.some(({ row, action }) => action === "release" && row.binding?.key === leadPin?.key);
      if (keptOnGone) {
        setFailures([
          `${title}: its computer was deleted, so its saved threads can't be kept without it. Choose to delete those chats too`,
        ]);
        setProgressText(null);
        setShowRows(true);
        return;
      }

      setRunningRows(mergedRows);
      setFailures([]);
      const failed: string[] = [];
      const succeededRowKeys = new Set<string>();

      for (const [index, { row, action }] of plan.entries()) {
        for (const thread of row.threads) handledThreadIdsRef.current.add(thread.id);
        setProgressText(`${row.laneName} (${index + 1}/${plan.length})…`);
        try {
          await runRow(row, action);
          completedRowKeysRef.current.add(row.key);
          succeededRowKeys.add(row.key);
        } catch (error) {
          failed.push(`${row.laneName}: ${plainErrorText(error, "it didn't answer")}`);
        }
      }

      // Keep failed/pending rows frozen (even if step 1 released their threads
      // and removed them from `liveRows`), dropping only rows whose full action succeeded.
      const remainingRows = mergedRows.filter((row) => !succeededRowKeys.has(row.key));
      setRunningRows(remainingRows);

      if (failed.length === 0) {
        setProgressText("Deleting Lead…");
        try {
          await releaseUnlistedThreads(handledThreadIdsRef.current);
          // On a deleted computer only saved copies are left, and none of them was kept.
          await onDeleteLeadChat(session, binding, { keepSubagents: !gone });
        } catch (error) {
          failed.push(`${title}: ${plainErrorText(error, "it didn't answer")}`);
        }
      }

      if (failed.length === 0) {
        onClose();
        return;
      }
      setFailures(failed);
      setProgressText(null);
      setShowRows(true);
    } finally {
      executingRef.current = false;
      setExecuting(false);
    }
  };

  const handleClose = () => {
    // What failed must not leave with the dialog.
    if (failures.length > 0) {
      showToast({
        id: `delete-lead-failed:${session.id}`,
        tone: "error",
        title: `Lead not deleted: ${plural(failures.length, "problem")}`,
        message: failures.join("\n"),
        durationMs: 0,
        replayMask: { message: true },
      });
    }
    onClose();
  };

  return (
    <Dialog
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !executing) handleClose();
      }}
      title={`Delete Lead "${title}"?`}
      description={withBorrowedLead(
        borrowedWarning,
        threadCount > 0
          ? `This Lead manages ${plural(threadCount, "thread")}. Choose what happens to them.`
          : "Delete this Lead chat.",
      )}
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
          onClick: handleClose,
          disabled: executing,
          variant: "secondary",
        },
      ]}
    >
      <div className="space-y-3">
        {rows.length > 0 ? (
          <>
            <div className="space-y-1.5" role="radiogroup" aria-label="Cleanup option">
              {PRESETS.map((option) => {
                const selected = preset === option.id;
                return (
                  <button
                    key={option.id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    disabled={executing}
                    data-testid={`delete-lead-preset-${option.id}`}
                    onClick={() => pickPreset(option.id)}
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
                      <span className="mt-0.5 block text-[11.5px] leading-snug text-muted-fg">{option.hint}</span>
                    </span>
                  </button>
                );
              })}
            </div>

            {awakeKept > 0 ? (
              <div className="px-1 text-[11.5px] text-[color:var(--color-warning)]" data-testid="delete-lead-cloud-awake">
                {awakeKept === 1
                  ? "1 Cloud computer stays awake until you put it to sleep or delete it."
                  : `${awakeKept} Cloud computers stay awake until you put them to sleep or delete them.`}
              </div>
            ) : null}

            <div className="rounded-lg border border-fg/[0.08] bg-fg/[0.02]">
              <button
                type="button"
                onClick={() => setShowRows((v) => !v)}
                aria-expanded={showRows}
                className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-[11.5px] font-medium text-fg/90 hover:text-fg"
              >
                <span className="inline-flex min-w-0 items-center gap-1.5">
                  {showRows ? <CaretDown size={11} weight="bold" className="shrink-0" /> : <CaretRight size={11} weight="bold" className="shrink-0" />}
                  <span className="truncate">What happens to each lane ({summaryCountsText})</span>
                </span>
                <span className="shrink-0 text-[11.5px] font-medium text-muted-fg">{showRows ? "Hide" : "Show"}</span>
              </button>

              {showRows ? (
                <div className="max-h-[240px] divide-y divide-fg/[0.06] overflow-y-auto border-t border-fg/[0.06]">
                  {rows.map((row) => {
                    const action = actionFor(row);
                    const options = leadCleanupActions(row);
                    const cloudCheck = row.cloud ? cloudChecks[row.cloud.instanceId] : undefined;
                    return (
                      <div key={row.key} className="flex items-start gap-2 px-3 py-2">
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            {row.cloud ? (
                              <Cloud size={12} weight="fill" className="shrink-0 text-[color:var(--color-accent)]" aria-hidden />
                            ) : (
                              <GitBranch size={12} className="shrink-0 text-muted-fg" aria-hidden />
                            )}
                            <span className="truncate text-[12px] font-medium text-fg" title={row.laneName}>
                              {row.laneName}
                            </span>
                            {row.machineName && !row.cloud ? (
                              <span className="shrink-0 text-[11.5px] text-muted-fg">on {row.machineName}</span>
                            ) : null}
                          </div>
                          <ul className="mt-0.5 space-y-px">
                            {row.threads.map((thread) => (
                              <li key={thread.id} className="truncate text-[11.5px] text-muted-fg" title={primarySessionLabel(thread)}>
                                {primarySessionLabel(thread)}
                              </li>
                            ))}
                          </ul>
                          <div className="mt-1 flex flex-wrap items-center gap-1">
                            {rowTags(row, action, laneChecks[row.key], cloudCheck).map((tag) => (
                              <span key={tag.text} className="kit-tag" data-tone={tag.tone}>{tag.text}</span>
                            ))}
                          </div>
                        </div>

                        {options.length > 1 ? (
                          <select
                            aria-label={`Action for ${row.laneName}`}
                            value={action}
                            disabled={executing}
                            onChange={(event) => {
                              setPreset("individual");
                              setChosen((prev) => ({ ...prev, [row.key]: event.target.value as LeadCleanupAction }));
                            }}
                            className="kit-input shrink-0 text-[11.5px]"
                            data-size="sm"
                          >
                            {options.map((option) => (
                              <option key={option} value={option}>{actionLabel(option, row)}</option>
                            ))}
                          </select>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              ) : null}
            </div>
          </>
        ) : null}

        {failures.length > 0 ? (
          <Banner
            layout="inline"
            testId="delete-lead-failures"
            model={{
              id: `delete-lead:${session.id}`,
              tone: "error",
              title: `Lead not deleted: ${plural(failures.length, "problem")}`,
              detail: "Try again, or choose something else above.",
              extra: (
                <ul className="list-disc space-y-0.5 pl-4 text-[11.5px]">
                  {failures.map((failure) => <li key={failure}>{failure}</li>)}
                </ul>
              ),
              actions: [{ label: "Retry", onClick: () => void handleConfirm(), disabled: executing }],
              dismiss: { onDismiss: () => setFailures([]) },
            }}
          />
        ) : null}
      </div>
    </Dialog>
  );
}
