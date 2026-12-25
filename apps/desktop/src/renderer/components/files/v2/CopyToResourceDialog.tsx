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
import { plainErrorText } from "../../../lib/plainError";
import { checkoutGroupNames, useAllMachineLanes, type LaneMachine } from "../../../state/laneMachineRouting";
import { showToast } from "../../app/toast/toastStore";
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
  const otherMachine = options.find((opt) => !opt.disabledReason && opt.pin && opt.pin.key !== sourcePinKey);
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
  const [error, setError] = useState<string | null>(null);
  const [copying, setCopying] = useState(false);
  const [progress, setProgress] = useState<FileTransferProgress | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  // Abort any active transfer when the dialog unmounts (including on request swap via host key).
  useEffect(() => () => {
    abortRef.current?.abort();
    abortRef.current = null;
  }, []);

  const groupedByMachine = useMemo<MachineDestinationGroup[]>(() => {
    const groups: MachineDestinationGroup[] = [];
    const groupNames = checkoutGroupNames(allMachineLanes.machines);
    for (const machine of allMachineLanes.machines) {
      const machineName = groupNames.get(machine.machineId) ?? machine.machineName;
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
      if (!request || !selectedOption || selectedOption.disabledReason) return;
      if (!destPath.trim()) {
        setError("Enter a destination path.");
        return;
      }

      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      setError(null);
      setConflictPath(null);
      setCopying(true);
      setProgress(null);

      try {
        const { workspace: destWorkspace, files: destFiles, pin: destPin } = await resolveDestinationWorkspace(selectedOption);
        if (controller.signal.aborted || abortRef.current !== controller) return;

        const sourceFiles = createPinnedFilesApi(request.sourcePin);
        const result = await copyBetweenWorkspaces({
          source: {
            files: sourceFiles,
            workspaceId: request.sourceWorkspaceId,
            path: request.sourcePath,
          },
          destination: {
            files: destFiles,
            workspaceId: destWorkspace.id,
            path: destPath,
          },
          isDirectory: request.isDirectory === true,
          conflictMode,
          signal: controller.signal,
          onProgress: (next) => {
            if (abortRef.current === controller) setProgress(next);
          },
        });

        if (controller.signal.aborted || abortRef.current !== controller) return;

        if (result.status === "conflict") {
          setConflictPath(result.existingPath);
          setCopying(false);
          return;
        }

        const itemName = basenameOfPath(result.destinationPath);
        const targetLabel = `${selectedOption.machineName} · ${selectedOption.laneName}`;
        closeCopyToResourceDialog();
        showToast({
          tone: "success",
          title: `Copied ${itemName}`,
          message: request.isDirectory
            ? `${result.filesCopied} file${result.filesCopied === 1 ? "" : "s"} → ${targetLabel}`
            : targetLabel,
          replayMask: { title: true, message: true },
          actions: request.isDirectory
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
        if (abortRef.current !== controller) return;
        if (err instanceof DOMException && err.name === "AbortError") {
          setCopying(false);
          setProgress(null);
          return;
        }
        setError(plainErrorText(err, `${BRAND.NAME} couldn't copy the ${request.isDirectory ? "folder" : "file"}.`));
        setCopying(false);
      } finally {
        if (abortRef.current === controller) {
          abortRef.current = null;
          if (controller.signal.aborted) {
            setCopying(false);
            setProgress(null);
          }
        }
      }
    },
    [destPath, request, resolveDestinationWorkspace, selectedOption],
  );

  if (!request) return null;

  const itemName = basenameOfPath(request.sourcePath);
  const genericTitle = request.isDirectory ? "Copy folder" : "Copy file";
  const canSubmit = Boolean(selectedOption && !selectedOption.disabledReason && destPath.trim() && !copying);

  const progressText = progress
    ? request.isDirectory && progress.totalFiles > 0
      ? `Copying ${progress.filesDone} / ${progress.totalFiles} files (${formatBytes(progress.bytesTransferred)})…`
      : progress.totalBytes
        ? `Copying ${formatBytes(progress.bytesTransferred)} / ${formatBytes(progress.totalBytes)}…`
        : `Copying ${formatBytes(progress.bytesTransferred)}…`
    : "Preparing copy…";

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
          label: copying ? "Copying…" : "Copy",
          variant: "solid",
          disabled: !canSubmit,
          busy: copying,
          onClick: () => void runCopy("ask"),
        },
        {
          label: "Cancel",
          variant: "secondary",
          onClick: () => {
            if (copying) {
              abortRef.current?.abort();
              setCopying(false);
              setProgress(null);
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
        if (!open) {
          abortRef.current?.abort();
          closeCopyToResourceDialog();
        }
      }}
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
                            setError(null);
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
              setError(null);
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
                </span>
              ),
              actions: [
                { label: "Replace", onClick: () => void runCopy("overwrite") },
                { label: "Keep both", onClick: () => void runCopy("rename") },
                { label: "Cancel", onClick: () => setConflictPath(null) },
              ],
            }}
          />
        ) : null}

        {error ? (
          <Banner
            layout="inline"
            model={{
              id: "copy-to-resource-error",
              tone: "error",
              title: <span data-ph-mask="">{error}</span>,
              ariaLabel: error,
              report: { surface: "files_copy_to_resource", technicalDetail: error },
              dismiss: { onDismiss: () => setError(null) },
            }}
          />
        ) : null}
      </div>
    </Dialog>
  );
}
