import React, { useCallback, useMemo, useRef, useState } from "react";
import { Desktop, Plus } from "@phosphor-icons/react";
import { useNavigate } from "react-router-dom";
import { BRAND } from "../../../shared/brand";
import { THIS_MACHINE_ID, UNNAMED_MACHINE_NAME } from "../../../shared/machineIdentity";
import type { RepositoryCopy } from "../../../shared/repositoryTab";
import { useCurrentProject } from "../../lib/useCurrentProject";
import { isWebClientMode } from "../../lib/webClientMode";
import { useActiveRepositoryTab, useActiveStartOn } from "../../state/repositoryScope";
import { CloneToMachineDialog, type CloneDialogMachine } from "../projects/CloneToMachineDialog";
import { repoKeyForOriginIdentity } from "../projects/projectCopies";
import { formatRemoteTargetError } from "../remoteTargets/remoteMachineModel";
import { Banner, type NoticeAction } from "../ui/notice";

/** A copy the account lists on a computer that this app has no saved connection to. */
const NOT_SAVED_PREFIX = "account-machine:";

/** Why a control is off while none of the project's computers is online. The page's notice names them. */
export const NEEDS_ONLINE_COMPUTER = "Needs a computer with this project online.";

/** More names than this and the title counts them. */
const NAMES_SHOWN = 3;
const LIST_FORMAT = new Intl.ListFormat("en", { type: "conjunction" });

export type ProjectComputers = {
  /** What is true of the project's computers, as a sentence with no full stop. */
  title: string;
  /** The next steps that work: connect a computer, or add a copy where one is missing. */
  actions: NoticeAction[];
  /** Why the last connect did not work. */
  error: string | null;
  /** Rendered once by whoever shows the actions. */
  dialog: React.ReactNode;
};

function computersTitle(copies: readonly RepositoryCopy[], projectName: string): string {
  if (!copies.length) return `No computer has a copy of ${projectName}`;
  const names = copies.map((copy) => copy.machineName).filter((name) => name !== UNNAMED_MACHINE_NAME);
  const unnamed = copies.length - names.length;
  if (unnamed) names.push(unnamed > 1 ? `${unnamed} other computers` : names.length ? "another computer" : UNNAMED_MACHINE_NAME);
  const plural = copies.length > 1;
  const who = names.length > NAMES_SHOWN ? `All ${copies.length} computers with ${projectName}` : LIST_FORMAT.format(names);
  // On, but the folder is not there: its drive is away, or it was moved.
  if (copies.every((copy) => copy.online)) return `${who} can't find ${plural ? "their folders" : "the folder"} of ${projectName}`;
  if (copies.every((copy) => copy.machineId.startsWith(NOT_SAVED_PREFIX))) {
    return `${who} ${plural ? "are" : "is"} not connected ${isWebClientMode() ? `to ${BRAND.NAME} Web` : "to this computer"}`;
  }
  return `${who} ${plural ? "are" : "is"} offline`;
}

/**
 * The computers of the open project while none of them can answer: what they
 * are doing, and what the person can do about it. DAEX knows online and
 * offline of an own computer, not that it sleeps, so it says offline.
 */
export function useProjectComputers(active = true): ProjectComputers {
  const navigate = useNavigate();
  const tab = useActiveRepositoryTab();
  const { choices } = useActiveStartOn(active);
  const [connecting, setConnecting] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState<CloneDialogMachine | null>(null);
  const attemptRef = useRef(0);

  const connect = useCallback(async (targetId: string) => {
    const attempt = ++attemptRef.current;
    setConnecting(targetId);
    setError(null);
    try {
      // The page follows the connection itself: a computer that comes online has its copy back.
      await window.ade.remoteRuntime.connect(targetId);
    } catch (failure) {
      if (attemptRef.current === attempt) setError(formatRemoteTargetError(failure));
    } finally {
      if (attemptRef.current === attempt) setConnecting(null);
    }
  }, []);

  const repoKey = tab?.kind === "account" ? repoKeyForOriginIdentity(tab.repoKeys[0]?.slice("repo:".length) ?? null) : null;
  const { name } = useCurrentProject();
  const projectName = name ?? tab?.displayName ?? "this project";

  return useMemo(() => {
    const copies: RepositoryCopy[] = [];
    for (const choice of choices) {
      if (choice.kind === "copy" && !copies.some((copy) => copy.machineId === choice.copy.machineId)) copies.push(choice.copy);
    }
    const saved = copies.filter((copy) => !copy.online && !copy.isThisMachine && !copy.machineId.startsWith(NOT_SAVED_PREFIX));
    const empty = choices.flatMap((choice) => (choice.kind === "clone" ? [choice] : []));
    const addTo = empty.find((choice) => choice.machineId === THIS_MACHINE_ID) ?? empty[0] ?? null;

    const actions: NoticeAction[] = saved.slice(0, 2).map((copy) => ({
      label: saved.length === 1 ? "Connect" : `Connect ${copy.machineName}`,
      onClick: () => void connect(copy.machineId),
      busy: connecting === copy.machineId,
      disabled: connecting !== null,
    }));
    if (addTo && repoKey) {
      actions.push({
        label: addTo.machineId === THIS_MACHINE_ID ? "Add a copy here" : `Add a copy on ${addTo.machineName}`,
        icon: <Plus size={12} weight="bold" />,
        onClick: () => setAdding({
          machineId: addTo.machineId,
          name: addTo.machineName,
          targetId: addTo.machineId === THIS_MACHINE_ID ? null : addTo.machineId,
        }),
      });
    }
    // Nothing to press, or a connect that failed: the page that knows more about that computer.
    if (!actions.length || error) {
      actions.push({ label: "Your computers", variant: "link", onClick: () => navigate("/settings?tab=machines") });
    }
    return {
      title: computersTitle(copies, projectName),
      actions,
      error,
      dialog: adding && repoKey ? (
        <CloneToMachineDialog
          open
          machine={adding}
          repoKey={repoKey}
          url={`https://${repoKey}`}
          repoName={projectName}
          confirmLabel="Add copy"
          onCancel={() => setAdding(null)}
          onReady={() => setAdding(null)}
        />
      ) : null,
    };
  }, [adding, choices, connect, connecting, error, navigate, projectName, repoKey]);
}

/**
 * What a project page shows when no computer with a copy of the project can
 * answer: which computers have it, and the way to get one back. `what` names
 * what waits, for a page that still shows the rest.
 */
export function NoProjectCopyNotice({ what = "These settings" }: { what?: string }) {
  const computers = useProjectComputers();
  return (
    <>
      <Banner
        layout="inline"
        testId="settings-no-project-copy"
        model={{
          id: "settings-no-project-copy",
          tone: "neutral",
          icon: <Desktop size={16} />,
          title: computers.title,
          detail: `${what} need a computer with this project online.`,
          actions: computers.actions,
          error: computers.error ?? undefined,
        }}
      />
      {computers.dialog}
    </>
  );
}
