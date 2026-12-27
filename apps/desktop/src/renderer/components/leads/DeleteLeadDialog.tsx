import { useMemo } from "react";
import { Trash } from "@phosphor-icons/react";
import { BRAND } from "../../../shared/brand";
import { unwrapParentSessionId } from "../../../shared/sessionSpawnNesting";
import type { LaneSummary, OpenProjectBinding, TerminalSessionSummary } from "../../../shared/types";
import { listSessionsCached } from "../../lib/sessionListCache";
import { primarySessionLabel } from "../../lib/sessions";
import { useAdeCloudLaneComputers } from "../../state/adeCloudLaneIndex";
import { useAppStore, useRootAppStore } from "../../state/appStore";
import { cloudComputerGone, cloudMachineKeyAtRest } from "../../state/cloudSavedChatsSync";
import { borrowedRunnersWarningForLead, useBorrowedWarning } from "../cloudLane/cloudRunnerDeleteNotice";
import { useLaneDeleteRun } from "../lanes/laneDelete/LaneDeleteDialog";
import { LaneDeleteForm } from "../lanes/laneDelete/LaneDeleteForm";
import { useLaneDelete, type LaneDeleteTarget } from "../lanes/laneDelete/laneDeletePlan";
import { deleteChatOrThrow, releaseChatFromParentOrThrow } from "../terminals/sessionLifecycleActions";
import { Dialog } from "../ui/dialog";
import { LeadAvatar } from "./LeadAvatar";
import { buildLeadLaneRows, useLeadLaneUsers, type LeadLaneRow } from "./deleteLeadPlan";
import { collectLeadManagedChildren } from "./leadApi";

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

/**
 * Delete Lead: the Lead's lanes, all ticked, in the same form as any lane
 * delete. The main checkout and the Lead's own lane stay, only the Lead's
 * chats in them go; a lane something else uses is named and not ticked. A lane
 * that isn't ticked stays with its chats, which become normal chats.
 */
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
  const deleteLanes = useLaneDeleteRun();
  const leadPin = binding ?? projectBinding ?? null;
  /** Only saved copies are left there: a chat can't be kept without its computer. */
  const leadComputerGone = cloudComputerGone(leadPin);

  const rows = useMemo(() => buildLeadLaneRows({
    leadLaneId: session.laneId,
    children: collectLeadManagedChildren({
      leadSessionId: session.id,
      localSessions,
      localLanes,
      localBinding: projectBinding ?? null,
      crossMachineSlices,
    }),
    cloudComputers,
  }), [cloudComputers, crossMachineSlices, localLanes, localSessions, projectBinding, session.id, session.laneId]);
  const knownSessions = useMemo(
    () => [...localSessions, ...Object.values(crossMachineSlices).flatMap((machine) => machine.sessions)],
    [crossMachineSlices, localSessions],
  );
  const users = useLeadLaneUsers(session.id, rows, knownSessions);

  const releaseThreads = async (row: LeadLaneRow) => {
    // A sleeping computer of its own keeps its chats as they are, and nothing
    // here deletes them: waking it to say so could use credits.
    if (row.binding && row.binding.key !== leadPin?.key && cloudMachineKeyAtRest(row.binding)) return;
    for (const thread of row.threads) await releaseChatFromParentOrThrow(thread.id, row.binding);
  };
  const deleteThreads = async (row: LeadLaneRow) => {
    for (const thread of row.threads) await deleteChatOrThrow(thread.id, row.binding, { permanent: cloudComputerGone(row.binding) });
  };

  /** Its chats can be more than the list names, and they go with it. */
  const unseenChats = (row: LeadLaneRow): string | null => {
    if (users[row.key]?.chatsRead !== false) return null;
    if (row.cloud?.asleep) return `${row.laneName} is asleep. Deleting it also deletes any chats missing from this list.`;
    return `${BRAND.NAME} couldn't check ${row.laneName}. Some of its chats may be missing from this list.`;
  };

  const targetOf = (row: LeadLaneRow): LaneDeleteTarget => {
    const chats = row.threads.map(primarySessionLabel).join(", ");
    const base = {
      key: row.key,
      laneId: row.laneId,
      laneName: row.laneName,
      branchRef: row.branchRef,
      machineName: row.cloud ? null : row.machineName,
      detail: chats,
      usedBy: null,
    };
    const goneToo = leadComputerGone && row.binding?.key === leadPin?.key;
    const place: LaneDeleteTarget["place"] = {
      kind: "chats",
      remove: (keepChats) => (keepChats ? releaseThreads(row) : deleteThreads(row)),
      ...(goneToo ? { cantKeep: "Their computer is gone, so they go too." } : {}),
    };
    if (goneToo) return { ...base, place, fixed: { ticked: true, why: "Its computer is gone. Its chats go with the Lead." } };
    switch (row.kind) {
      case "lead_lane":
        return { ...base, place, fixed: { ticked: true, why: "The Lead's own lane stays. Only its chats go." } };
      case "main_checkout":
        return { ...base, place, detail: `It stays. Only the Lead's chats in it go: ${chats}` };
      case "unknown":
        return { ...base, place, fixed: { ticked: false, why: "This lane isn't loaded, so it stays." } };
      case "cloud":
      case "lane":
        return {
          ...base,
          usedBy: users[row.key]?.user,
          unseenChats: unseenChats(row),
          releaseChats: () => releaseThreads(row),
          ...(row.cloud
            ? { place: { kind: "cloud", instanceId: row.cloud.instanceId, hasLane: true, pin: row.binding }, origin: row.cloud.origin }
            : { place: { kind: "local", pin: row.binding } }),
        };
    }
  };
  const plan = useLaneDelete({ targets: rows.map(targetOf), active: true, mayBeEmpty: true });

  const going = plan.picked.flatMap(({ target, choices }) => {
    const row = rows.find((entry) => entry.key === target.key);
    return row ? [{ row, target, keepChats: choices.keepChats.on }] : [];
  });
  const borrowedWarning = useBorrowedWarning([binding, ...rows.map((row) => row.binding)], () => borrowedRunnersWarningForLead(session.id, {
    chatIds: going.flatMap(({ row, target, keepChats }) => (target.place.kind === "chats" && !keepChats ? row.threads.map((thread) => thread.id) : [])),
    // A local lane's kept chats are copies, so what they borrowed goes.
    laneIds: going.flatMap(({ row, target, keepChats }) => (target.place.kind === "local" || (target.place.kind === "cloud" && !keepChats) ? [row.laneId] : [])),
    instanceIds: going.flatMap(({ row, keepChats }) => (row.cloud && !keepChats ? [row.cloud.instanceId] : [])),
    leadComputerGone,
  }, localSessions));

  /** Archived and long settled threads are in no list here, but they are still attached to the Lead. */
  const releaseUnlistedThreads = async () => {
    if (!leadPin || leadComputerGone || cloudMachineKeyAtRest(leadPin)) return;
    const listed = new Set(rows.flatMap((row) => row.threads.map((thread) => thread.id)));
    for (const thread of await listSessionsCached({ limit: null }, { force: true }, leadPin)) {
      if (thread.spawnKind !== "subagent" || listed.has(thread.id)) continue;
      if (unwrapParentSessionId(thread.orchestrationParentSessionId) !== session.id) continue;
      await releaseChatFromParentOrThrow(thread.id, leadPin);
    }
  };

  const confirm = () => {
    const staying = rows.filter((row) => !plan.picked.some(({ target }) => target.key === row.key));
    void deleteLanes(plan.picks(), {
      name: title,
      remove: async () => {
        for (const row of staying) await releaseThreads(row);
        await releaseUnlistedThreads();
        // On a deleted computer only saved copies are left, and none of them was kept.
        await onDeleteLeadChat(session, binding, { keepSubagents: !leadComputerGone });
      },
    });
    onClose();
  };

  const lanes = plan.picked.filter(({ target }) => target.place.kind !== "chats").length;
  const stays = plan.rows.some((row) => !row.ticked);
  return (
    <Dialog
      open
      onOpenChange={(open) => { if (!open) onClose(); }}
      title={`Delete ${title}?`}
      description={rows.length
        ? "The Lead's chat goes with the lanes you tick."
        : "The Lead's chat goes. It has no lanes."}
      icon={session.lead ? <LeadAvatar lead={session.lead} seed={title} size={24} /> : <Trash size={16} weight="duotone" />}
      tone="error"
      size="md"
      testId="delete-lead-dialog"
      footerStart={plan.blocked ? <span className="lane-del-note">{plan.blocked}</span> : undefined}
      actions={[
        {
          label: lanes ? `Delete Lead and ${lanes === 1 ? "1 lane" : `${lanes} lanes`}` : "Delete Lead",
          onClick: confirm,
          disabled: plan.blocked != null,
          variant: "solid",
        },
        { label: "Cancel", onClick: onClose, variant: "secondary" },
      ]}
    >
      <LaneDeleteForm
        plan={plan}
        onLeave={onClose}
        borrowedWarning={borrowedWarning}
        alwaysList
        note={stays ? "Lanes you don't tick stay in Work with their chats." : undefined}
      />
    </Dialog>
  );
}
