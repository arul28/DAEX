import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  Check,
  CircleNotch,
  Cloud,
  CopySimple,
  Desktop,
  FolderSimple,
  GitBranch,
} from "@phosphor-icons/react";
import type { FilesWorkspace, OpenProjectBinding } from "../../../../shared/types";
import { isAccountAnsweredPin } from "../../../../shared/adeCloud/binding";
import { BRAND } from "../../../../shared/brand";
import { formatBytes } from "../../../../shared/formatting";
import { laneDisplayName, PRIMARY_LANE_DISPLAY_NAME } from "../../../../shared/laneDisplayName";
import { navigateToAppTarget } from "../../../lib/openExternal";
import { sameBindingKey } from "../../../lib/pathUtils";
import { plainErrorText } from "../../../lib/plainError";
import { useAllMachineLanes, type LaneMachine } from "../../../state/laneMachineRouting";
import { READABLE_TOAST_DURATION_MS, showToast } from "../../app/toast/toastStore";
import { Dialog, type DialogAction } from "../../ui/dialog";
import { Banner } from "../../ui/notice";
import { cn } from "../../ui/cn";
import { closeCopyToResourceDialog, useCopyToResourceRequest } from "./copyToResourceStore";
import { createPinnedFilesApi, type PinnedFilesApi } from "./pinnedFilesApi";
import {
  basenameOfPath,
  copyBetweenWorkspaces,
  type CopyConflictMode,
  type FileTransferProgress,
} from "./fileTransfer";

type DestinationOption = {
  key: string;
  machineId: string;
  machineName: string;
  isThisMachine: boolean;
  isCloud: boolean;
  online: boolean;
  disabledReason: string | null;
  pin: OpenProjectBinding | null;
  laneId: string | null;
  laneName: string;
  branchRef: string | null;
};

type MachineDestinationGroup = {
  machineId: string;
  machineName: string;
  isThisMachine: boolean;
  isCloud: boolean;
  online: boolean;
  disabledReason: string | null;
  items: DestinationOption[];
};

/** How the last copy stopped: shown in the dialog until the next copy starts. */
type StoppedCopy = {
  /** Null when the person canceled. */
  error: string | null;
  detail: string | null;
  /** Folder copies: files known to be at the destination, relative to the copied folder. */
  copiedPaths: string[];
};

/** File names listed in a toast, which has no room for the full list. */
const TOAST_FILE_NAMES = 3;

/** The files that arrived before a folder copy stopped, and where they are. */
function partialCopyText(args: {
  copiedPaths: readonly string[];
  totalFiles: number;
  folder: string;
  /** A failed call may still have landed, so the last file is not certain. */
  failed: boolean;
}): string {
  const count = args.copiedPaths.length;
  const files = `${count} of ${args.totalFiles} files`;
  return args.failed
    ? `${files} ${count === 1 ? "is" : "are"} confirmed in ${args.folder}. The file being copied when it stopped may be there too.`
    : `${files} ${count === 1 ? "was" : "were"} copied to ${args.folder}.`;
}

function disabledReasonForMachine(machine: LaneMachine): string | null {
  if (!machine.online) {
    return machine.isAdeCloud
      ? "Asleep — wake from its chat first"
      : "Offline";
  }
  const binding = machine.binding ?? machine.pin;
  if (!binding || isAccountAnsweredPin(binding)) {
    return machine.isAdeCloud
      ? "Asleep — wake from its chat first"
      : "Not connected";
  }
  return null;
}

function defaultSelectedKey(
  options: readonly DestinationOption[],
  sourcePinKey: string,
  sourceWorkspaceId: string,
): string | null {
  const otherMachine = options.find((opt) => !opt.disabledReason && opt.pin && !sameBindingKey(opt.pin.key, sourcePinKey));
  if (otherMachine) return otherMachine.key;
  const otherLane = options.find(
    (opt) => !opt.disabledReason && opt.pin && (opt.laneId ?? "") !== sourceWorkspaceId,
  );
  if (otherLane) return otherLane.key;
  return options.find((opt) => !opt.disabledReason)?.key ?? null;
}

export function CopyToResourceDialog() {
  const request = useCopyToResourceRequest();
  const allMachineLanes = useAllMachineLanes(Boolean(request));
  const listboxLabelId = useId();
  const pathInputId = useId();
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [destPath, setDestPath] = useState(() => request?.sourcePath ?? "");
  const [conflictPath, setConflictPath] = useState<string | null>(null);
  const [stopped, setStopped] = useState<StoppedCopy | null>(null);
  const [copying, setCopying] = useState(false);
  const [canceling, setCanceling] = useState(false);
  const [progress, setProgress] = useState<FileTransferProgress | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);

  // Abort any active transfer when the dialog unmounts (including on request
  // swap via host key). The copy then reports how it ended in a toast.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, []);

  const groupedByMachine = useMemo<MachineDestinationGroup[]>(() => {
    const groups: MachineDestinationGroup[] = [];
    for (const machine of allMachineLanes.machines) {
      const machineName = machine.checkoutLabel;
      const binding = machine.binding ?? machine.pin ?? null;
      const disabledReason = disabledReasonForMachine(machine);
      const machineLanes = allMachineLanes.lanesByMachineId.get(machine.machineId) ?? [];

      const items: DestinationOption[] = machineLanes.length === 0
        ? [{
            key: `${machine.machineId}::primary`,
            machineId: machine.machineId,
            machineName,
            isThisMachine: machine.isThisMachine,
            isCloud: Boolean(machine.isAdeCloud),
            online: machine.online,
            disabledReason,
            pin: binding,
            laneId: null,
            laneName: PRIMARY_LANE_DISPLAY_NAME,
            branchRef: null,
          }]
        : machineLanes.map((lane) => ({
            key: `${machine.machineId}::${lane.id}`,
            machineId: machine.machineId,
            machineName,
            isThisMachine: machine.isThisMachine,
            isCloud: Boolean(machine.isAdeCloud),
            online: machine.online,
            disabledReason,
            pin: binding,
            laneId: lane.id,
            laneName: laneDisplayName(lane),
            branchRef: lane.branchRef?.replace(/^refs\/heads\//, "") ?? null,
          }));

      groups.push({
        machineId: machine.machineId,
        machineName,
        isThisMachine: machine.isThisMachine,
        isCloud: Boolean(machine.isAdeCloud),
        online: machine.online,
        disabledReason,
        items,
      });
    }
    return groups;
  }, [allMachineLanes.lanesByMachineId, allMachineLanes.machines]);

  const options = useMemo(
    () => groupedByMachine.flatMap((group) => group.items),
    [groupedByMachine],
  );

  // Select the best default destination as soon as machines are available.
  useEffect(() => {
    if (!request || selectedKey) return;
    const next = defaultSelectedKey(options, request.sourcePin.key, request.sourceWorkspaceId);
    if (next) setSelectedKey(next);
  }, [options, request, selectedKey]);

  const selectedOption = useMemo(
    () => options.find((opt) => opt.key === selectedKey) ?? null,
    [options, selectedKey],
  );

  const resolveDestinationWorkspace = useCallback(
    async (option: DestinationOption): Promise<{ workspace: FilesWorkspace; files: PinnedFilesApi; pin: OpenProjectBinding }> => {
      if (!option.pin) {
        throw new Error(`${option.machineName} is not reachable right now.`);
      }
      const destFiles = createPinnedFilesApi(option.pin);
      const workspaces = await destFiles.listWorkspaces();
      const matched = option.laneId
        ? workspaces.find((ws) => ws.laneId === option.laneId) ?? null
        : workspaces.find((ws) => ws.kind === "primary") ?? workspaces[0] ?? null;
      if (!matched) {
        throw new Error(`Could not find "${option.laneName}" on ${option.machineName}.`);
      }
      return { workspace: matched, files: destFiles, pin: option.pin };
    },
    [],
  );

  const runCopy = useCallback(
    async (conflictMode: CopyConflictMode) => {
      // A canceled copy still owns the destination until its last write settles.
      if (abortRef.current) return;
      if (!request || !selectedOption || selectedOption.disabledReason) return;
      if (!destPath.trim()) {
        setStopped({ error: "Enter a destination path.", detail: null, copiedPaths: [] });
        return;
      }

      const controller = new AbortController();
      abortRef.current = controller;
      setStopped(null);
      setConflictPath(null);
      setCopying(true);
      setCanceling(false);
      setProgress(null);

      const isDirectory = request.isDirectory === true;
      const targetLabel = `${selectedOption.machineName} · ${selectedOption.laneName}`;
      const copiedPaths: string[] = [];
      let actualDestination = destPath;
      let totalFiles = 0;

      try {
        const { workspace: destWorkspace, files: destFiles, pin: destPin } = await resolveDestinationWorkspace(selectedOption);

        const result = await copyBetweenWorkspaces({
          source: {
            files: createPinnedFilesApi(request.sourcePin),
            workspaceId: request.sourceWorkspaceId,
            path: request.sourcePath,
          },
          destination: {
            files: destFiles,
            workspaceId: destWorkspace.id,
            path: destPath,
          },
          isDirectory,
          conflictMode,
          signal: controller.signal,
          onProgress: (next) => {
            // A folder reports each file once, after it is in place.
            if (isDirectory && next.currentPath) {
              actualDestination = next.destinationPath ?? destPath;
              copiedPaths.push(next.currentPath);
              totalFiles = next.totalFiles;
            }
            if (mountedRef.current) setProgress(next);
          },
        });

        if (result.status === "conflict") {
          if (mountedRef.current && !controller.signal.aborted) setConflictPath(result.existingPath);
          return;
        }

        // Canceling during the last write is too late to stop it: the copy is
        // complete, so it is reported as copied.
        const copiedText = isDirectory
          ? `${result.filesCopied} file${result.filesCopied === 1 ? "" : "s"} → ${targetLabel}`
          : targetLabel;
        // After an unmount the store may already hold another request.
        if (mountedRef.current) closeCopyToResourceDialog();
        showToast({
          tone: "success",
          title: `Copied ${basenameOfPath(result.destinationPath)}`,
          message: controller.signal.aborted ? `Finished before it could be canceled. ${copiedText}` : copiedText,
          replayMask: { title: true, message: true },
          actions: isDirectory
            ? undefined
            : [{
                label: "Open in Files",
                onClick: () => {
                  navigateToAppTarget({
                    kind: "file",
                    path: result.destinationPath,
                    laneId: selectedOption.laneId,
                    filesPin: destPin,
                  });
                },
              }],
        });
      } catch (err) {
        const canceled = err instanceof DOMException && err.name === "AbortError";
        const error = canceled
          ? null
          : plainErrorText(err, `${BRAND.NAME} couldn't copy the ${isDirectory ? "folder" : "file"}.`);
        const detail = copiedPaths.length > 0
          ? partialCopyText({
              copiedPaths,
              totalFiles,
              folder: `${actualDestination} in ${targetLabel}`,
              failed: !canceled,
            })
          : null;

        if (mountedRef.current) {
          // Canceling before anything was copied just returns to the form.
          if (error || detail) setStopped({ error, detail, copiedPaths });
          return;
        }
        // The dialog was closed mid-copy. Say so only if something may be left behind.
        if (!error && !detail) return;
        const names = copiedPaths.slice(0, TOAST_FILE_NAMES).join(", ");
        const more = copiedPaths.length - TOAST_FILE_NAMES;
        showToast({
          tone: "warning",
          title: `Copy of ${basenameOfPath(request.sourcePath)} stopped`,
          message: [error, detail, names && `Copied: ${names}${more > 0 ? ` and ${more} more` : ""}.`]
            .filter(Boolean)
            .join(" "),
          replayMask: { title: true, message: true },
          durationMs: READABLE_TOAST_DURATION_MS,
        });
      } finally {
        if (abortRef.current === controller) {
          abortRef.current = null;
          setCopying(false);
          setCanceling(false);
          setProgress(null);
        }
      }
    },
    [destPath, request, resolveDestinationWorkspace, selectedOption],
  );

  if (!request) return null;

  // A list of copied files names its own destination, so it stays while the
  // person picks another one.
  const clearErrorOnEdit = () => setStopped((current) => (current?.copiedPaths.length ? current : null));

  const itemName = basenameOfPath(request.sourcePath);
  const genericTitle = request.isDirectory ? "Copy folder" : "Copy file";
  const canSubmit = Boolean(selectedOption && !selectedOption.disabledReason && destPath.trim() && !copying);

  let progressText = "Preparing copy…";
  if (canceling) {
    progressText = "Canceling…";
  } else if (progress && request.isDirectory && progress.totalFiles > 0) {
    progressText = `Copying ${progress.filesDone} / ${progress.totalFiles} files (${formatBytes(progress.bytesTransferred)})…`;
  } else if (progress) {
    progressText = progress.totalBytes
      ? `Copying ${formatBytes(progress.bytesTransferred)} / ${formatBytes(progress.totalBytes)}…`
      : `Copying ${formatBytes(progress.bytesTransferred)}…`;
  }

  const footerActions: DialogAction[] = conflictPath
    ? [
        {
          label: "Cancel",
          variant: "secondary",
          onClick: () => closeCopyToResourceDialog(),
        },
      ]
    : [
        {
          // Always asks first, so a retry never replaces files on its own.
          label: copying ? "Copying…" : stopped ? "Try again" : "Copy",
          variant: "solid",
          disabled: !canSubmit,
          busy: copying,
          onClick: () => void runCopy("ask"),
        },
        {
          label: canceling ? "Canceling…" : stopped ? "Close" : "Cancel",
          variant: "secondary",
          disabled: canceling,
          onClick: () => {
            if (copying) {
              // The copy ends by itself once the write in flight settles, and
              // only then is it known what was copied.
              setCanceling(true);
              abortRef.current?.abort();
            } else {
              closeCopyToResourceDialog();
            }
          },
        },
      ];

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        // Unmounting cancels a running copy.
        if (!open) closeCopyToResourceDialog();
      }}
      // A stray click must not cancel a copy or lose the list of copied files.
      closeOnScrimClick={!copying && !stopped?.copiedPaths.length}
      title={genericTitle}
      titleContent={(
        <span data-ph-mask="">
          {request.isDirectory ? `Copy folder "${itemName}"` : `Copy "${itemName}"`}
        </span>
      )}
      icon={request.isDirectory ? <FolderSimple size={15} /> : <CopySimple size={15} />}
      width="min(460px, 92vw)"
      maxHeight="80vh"
      testId="copy-to-resource-dialog"
      footerStart={copying ? (
        <span className="inline-flex items-center gap-1.5 truncate text-[11px] text-muted-fg">
          <CircleNotch size={12} className="shrink-0 animate-spin" />
          <span className="truncate">{progressText}</span>
        </span>
      ) : null}
      actions={footerActions}
    >
      <div className="flex flex-col gap-3">
        {request.sourceLabel ? (
          <div className="truncate text-[11px] text-muted-fg" data-ph-mask="">
            From <span className="text-fg/80">{request.sourceLabel}</span>
          </div>
        ) : null}

        <div className="flex flex-col gap-1.5">
          <span id={listboxLabelId} className="text-[11px] font-medium text-muted-fg">
            Destination computer & lane
          </span>
          <div
            role="listbox"
            aria-labelledby={listboxLabelId}
            className="max-h-56 overflow-y-auto rounded-md border border-fg/10 bg-fg/[0.02] p-1"
          >
            {groupedByMachine.length === 0 ? (
              <div className="px-2.5 py-4 text-center text-xs text-muted-fg">
                No connected computers with this project are available.
              </div>
            ) : (
              groupedByMachine.map((group) => (
                <div key={group.machineId} className="mb-1 last:mb-0">
                  <div className="flex min-w-0 items-center gap-1.5 px-2 py-1 text-[11px] font-medium text-muted-fg">
                    {group.isCloud ? <Cloud size={12} className="shrink-0" /> : <Desktop size={12} className="shrink-0" />}
                    <span className="min-w-0 truncate" data-ph-mask="">{group.machineName}</span>
                    {group.disabledReason ? (
                      <span className="ml-auto shrink-0 text-[10px] font-normal text-muted-fg/70">
                        {group.disabledReason}
                      </span>
                    ) : null}
                  </div>
                  <div className="flex flex-col gap-0.5">
                    {group.items.map((option) => {
                      const isSelected = option.key === selectedKey;
                      const disabled = Boolean(option.disabledReason) || copying;
                      return (
                        <button
                          key={option.key}
                          type="button"
                          role="option"
                          aria-selected={isSelected}
                          disabled={disabled}
                          onClick={() => {
                            setSelectedKey(option.key);
                            setConflictPath(null);
                            clearErrorOnEdit();
                          }}
                          className={cn(
                            "flex w-full items-center gap-2 rounded px-2.5 py-1.5 text-left text-xs transition-colors",
                            isSelected
                              ? "bg-accent/15 text-fg"
                              : "text-fg/85 hover:bg-fg/[0.06]",
                            disabled && "cursor-not-allowed opacity-45 hover:bg-transparent",
                          )}
                        >
                          <GitBranch size={12} className="shrink-0 text-muted-fg" />
                          <span className="min-w-0 flex-1 truncate" data-ph-mask="">{option.laneName}</span>
                          {option.branchRef && option.branchRef !== option.laneName ? (
                            <span className="max-w-[120px] shrink-0 truncate font-mono text-[10px] text-muted-fg/70" data-ph-mask="">
                              {option.branchRef}
                            </span>
                          ) : null}
                          {isSelected ? <Check size={13} weight="bold" className="shrink-0 text-accent" /> : null}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))
            )}
          </div>
        </div>

        <div className="flex flex-col gap-1">
          <label htmlFor={pathInputId} className="text-[11px] font-medium text-muted-fg">
            Destination path
          </label>
          <input
            id={pathInputId}
            type="text"
            value={destPath}
            disabled={copying}
            data-ph-mask=""
            onChange={(event) => {
              setDestPath(event.target.value);
              setConflictPath(null);
              clearErrorOnEdit();
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter" && canSubmit && !conflictPath) {
                event.preventDefault();
                void runCopy("ask");
              }
            }}
            placeholder="path/to/file"
            className="w-full rounded-md border border-fg/12 bg-fg/[0.03] px-2.5 py-1.5 font-mono text-xs text-fg outline-none focus:border-accent disabled:opacity-60"
          />
        </div>

        {conflictPath ? (
          <Banner
            layout="inline"
            model={{
              id: "copy-to-resource-conflict",
              tone: "warning",
              title: "Destination already exists",
              detail: (
                <span data-ph-mask="">
                  {conflictPath} already exists in {selectedOption?.machineName} · {selectedOption?.laneName}.
                  {request.isDirectory
                    ? " Merging replaces files that have the same path and leaves all other files there. Keep both copies into a new numbered folder."
                    : null}
                </span>
              ),
              actions: [
                { label: request.isDirectory ? "Merge and replace files" : "Replace", onClick: () => void runCopy("overwrite") },
                { label: "Keep both", onClick: () => void runCopy("rename") },
                { label: "Cancel", onClick: () => setConflictPath(null) },
              ],
            }}
          />
        ) : null}

        {stopped ? (
          <Banner
            layout="inline"
            model={{
              id: "copy-to-resource-stopped",
              tone: stopped.error ? "error" : "warning",
              title: stopped.error ? <span data-ph-mask="">{stopped.error}</span> : "Copy canceled",
              ariaLabel: stopped.error ?? "Copy canceled",
              detail: stopped.detail ? (
                <span data-ph-mask="">
                  {stopped.detail} Try again checks the destination and asks before it replaces anything.
                </span>
              ) : undefined,
              extra: stopped.copiedPaths.length > 0 ? (
                <details className="text-[11px] text-muted-fg">
                  <summary className="cursor-pointer">Show copied files</summary>
                  <pre className="mt-1 max-h-32 select-text overflow-y-auto whitespace-pre-wrap break-all font-mono text-[10px] text-fg/80">
                    {stopped.copiedPaths.join("\n")}
                  </pre>
                </details>
              ) : undefined,
              report: stopped.error
                ? { surface: "files_copy_to_resource", technicalDetail: stopped.error }
                : undefined,
              dismiss: { onDismiss: () => setStopped(null) },
            }}
          />
        ) : null}
      </div>
    </Dialog>
  );
}
