import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  CircleNotch,
  Cloud,
  CopySimple,
  Desktop,
  FolderSimple,
  GitBranch,
  WarningCircle,
} from "@phosphor-icons/react";
import type { FilesWorkspace, OpenProjectBinding } from "../../../../shared/types";
import { isAccountAnsweredPin } from "../../../../shared/adeCloud/binding";
import { BRAND } from "../../../../shared/brand";
import { formatBytes } from "../../../../shared/formatting";
import { laneDisplayName } from "../../../../shared/laneDisplayName";
import { navigateToAppTarget } from "../../../lib/openExternal";
import { plainErrorText } from "../../../lib/plainError";
import { useAllMachineLanes, type LaneMachine } from "../../../state/laneMachineRouting";
import { showToast } from "../../app/toast/toastStore";
import { Dialog } from "../../ui/dialog";
import { cn } from "../../ui/cn";
import { closeCopyToResourceDialog, useCopyToResourceRequest } from "./copyToResourceStore";
import { createPinnedFilesApi } from "./pinnedFilesApi";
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
  // Prefer an online destination on a DIFFERENT machine first (the primary
  // cross-machine workflow), else another lane on the same machine, else any online target.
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
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [destPath, setDestPath] = useState("");
  const [conflictPath, setConflictPath] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copying, setCopying] = useState(false);
  const [progress, setProgress] = useState<FileTransferProgress | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const options = useMemo<DestinationOption[]>(() => {
    const list: DestinationOption[] = [];
    for (const machine of allMachineLanes.machines) {
      const binding = machine.binding ?? machine.pin ?? null;
      const disabledReason = disabledReasonForMachine(machine);
      const machineLanes = allMachineLanes.lanesByMachineId.get(machine.machineId) ?? [];

      if (machineLanes.length === 0) {
        list.push({
          key: `${machine.machineId}::primary`,
          machineId: machine.machineId,
          machineName: machine.machineName,
          isThisMachine: machine.isThisMachine,
          isCloud: Boolean(machine.isAdeCloud),
          online: machine.online,
          disabledReason,
          pin: binding,
          laneId: null,
          laneName: "Primary workspace",
          branchRef: null,
        });
        continue;
      }

      for (const lane of machineLanes) {
        list.push({
          key: `${machine.machineId}::${lane.id}`,
          machineId: machine.machineId,
          machineName: machine.machineName,
          isThisMachine: machine.isThisMachine,
          isCloud: Boolean(machine.isAdeCloud),
          online: machine.online,
          disabledReason,
          pin: binding,
          laneId: lane.id,
          laneName: laneDisplayName(lane),
          branchRef: lane.branchRef?.replace(/^refs\/heads\//, "") ?? null,
        });
      }
    }
    return list;
  }, [allMachineLanes.lanesByMachineId, allMachineLanes.machines]);

  const groupedByMachine = useMemo(() => {
    const groups: Array<{
      machineId: string;
      machineName: string;
      isThisMachine: boolean;
      isCloud: boolean;
      online: boolean;
      disabledReason: string | null;
      items: DestinationOption[];
    }> = [];
    const byId = new Map<string, (typeof groups)[number]>();
    for (const option of options) {
      let group = byId.get(option.machineId);
      if (!group) {
        group = {
          machineId: option.machineId,
          machineName: option.machineName,
          isThisMachine: option.isThisMachine,
          isCloud: option.isCloud,
          online: option.online,
          disabledReason: option.disabledReason,
          items: [],
        };
        byId.set(option.machineId, group);
        groups.push(group);
      }
      group.items.push(option);
    }
    return groups;
  }, [options]);

  // Reset form state whenever a new copy request opens.
  useEffect(() => {
    if (!request) {
      abortRef.current?.abort();
      abortRef.current = null;
      setCopying(false);
      setProgress(null);
      setConflictPath(null);
      setError(null);
      return;
    }
    setDestPath(request.sourcePath);
    setConflictPath(null);
    setError(null);
    setCopying(false);
    setProgress(null);
    setSelectedKey(defaultSelectedKey(options, request.sourcePin.key, request.sourceWorkspaceId));
    // Intentionally reset only when the request identity changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request]);

  // Fill in a default selection if machines finish loading right after open.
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
    async (option: DestinationOption): Promise<{ workspace: FilesWorkspace; pin: OpenProjectBinding }> => {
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
      return { workspace: matched, pin: option.pin };
    },
    [],
  );

  const runCopy = useCallback(
    async (conflictMode: CopyConflictMode) => {
      if (!request || !selectedOption || selectedOption.disabledReason) return;
      const trimmedDest = destPath.trim();
      if (!trimmedDest) {
        setError("Enter a destination path.");
        return;
      }

      setError(null);
      setConflictPath(null);
      setCopying(true);
      setProgress(null);
      const controller = new AbortController();
      abortRef.current = controller;

      try {
        const { workspace: destWorkspace, pin: destPin } = await resolveDestinationWorkspace(selectedOption);
        const sourceFiles = createPinnedFilesApi(request.sourcePin);
        const destFiles = createPinnedFilesApi(destPin);

        const result = await copyBetweenWorkspaces({
          source: {
            files: sourceFiles,
            workspaceId: request.sourceWorkspaceId,
            path: request.sourcePath,
          },
          destination: {
            files: destFiles,
            workspaceId: destWorkspace.id,
            path: trimmedDest,
          },
          isDirectory: request.isDirectory === true,
          conflictMode,
          signal: controller.signal,
          onProgress: (next) => setProgress(next),
        });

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
        }
      }
    },
    [destPath, request, resolveDestinationWorkspace, selectedOption],
  );

  if (!request) return null;

  const itemName = basenameOfPath(request.sourcePath);
  const title = request.isDirectory ? `Copy folder "${itemName}"` : `Copy "${itemName}"`;
  const canSubmit = Boolean(selectedOption && !selectedOption.disabledReason && destPath.trim() && !copying);

  const progressText = progress
    ? request.isDirectory && progress.totalFiles > 0
      ? `Copying ${progress.filesDone} / ${progress.totalFiles} files (${formatBytes(progress.bytesTransferred)})…`
      : progress.totalBytes
        ? `Copying ${formatBytes(progress.bytesTransferred)} / ${formatBytes(progress.totalBytes)}…`
        : `Copying ${formatBytes(progress.bytesTransferred)}…`
    : "Preparing copy…";

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) {
          abortRef.current?.abort();
          closeCopyToResourceDialog();
        }
      }}
      title={title}
      icon={request.isDirectory ? <FolderSimple size={15} /> : <CopySimple size={15} />}
      width="min(460px, 92vw)"
      maxHeight="80vh"
      testId="copy-to-resource-dialog"
    >
      <div className="flex flex-col gap-3">
        {request.sourceLabel ? (
          <div className="truncate text-[11px] text-muted-fg">
            From <span className="text-fg/80">{request.sourceLabel}</span>
          </div>
        ) : null}
        <div className="flex flex-col gap-1.5">
          <label className="text-[11px] font-medium text-muted-fg">Destination computer & lane</label>
          <div className="max-h-56 overflow-y-auto rounded-md border border-fg/10 bg-fg/[0.02] p-1">
            {groupedByMachine.length === 0 ? (
              <div className="px-2.5 py-4 text-center text-xs text-muted-fg">
                No connected computers with this project are available.
              </div>
            ) : (
              groupedByMachine.map((group) => (
                <div key={group.machineId} className="mb-1 last:mb-0">
                  <div className="flex items-center gap-1.5 px-2 py-1 text-[11px] font-medium text-muted-fg">
                    {group.isCloud ? <Cloud size={12} /> : <Desktop size={12} />}
                    <span className="truncate">{group.machineName}</span>
                    {group.disabledReason ? (
                      <span className="ml-auto text-[10px] font-normal text-muted-fg/70">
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
                          <span className="min-w-0 flex-1 truncate">{option.laneName}</span>
                          {option.branchRef && option.branchRef !== option.laneName ? (
                            <span className="max-w-[120px] truncate font-mono text-[10px] text-muted-fg/70">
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
          <label htmlFor="copy-to-resource-path" className="text-[11px] font-medium text-muted-fg">
            Destination path
          </label>
          <input
            id="copy-to-resource-path"
            type="text"
            value={destPath}
            disabled={copying}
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
          <div className="flex flex-col gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 p-2.5 text-xs">
            <div className="flex items-start gap-1.5 text-fg">
              <WarningCircle size={15} className="mt-0.5 shrink-0 text-amber-400" />
              <span>
                <span className="font-mono">{conflictPath}</span> already exists in{" "}
                {selectedOption?.machineName} · {selectedOption?.laneName}.
              </span>
            </div>
            <div className="flex items-center justify-end gap-1.5">
              <button
                type="button"
                onClick={() => setConflictPath(null)}
                className="kit-btn kit-btn-ghost"
                data-size="sm"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void runCopy("rename")}
                className="kit-btn kit-btn-secondary"
                data-size="sm"
              >
                Keep both
              </button>
              <button
                type="button"
                onClick={() => void runCopy("overwrite")}
                className="kit-btn kit-btn-primary"
                data-size="sm"
              >
                Replace
              </button>
            </div>
          </div>
        ) : null}

        {error ? (
          <div className="rounded-md border border-red-500/25 bg-red-500/10 px-2.5 py-2 text-xs text-red-300">
            {error}
          </div>
        ) : null}

        <div className="flex items-center justify-between gap-2 pt-1">
          <div className="min-w-0 flex-1 truncate text-[11px] text-muted-fg">
            {copying ? (
              <span className="inline-flex items-center gap-1.5">
                <CircleNotch size={12} className="animate-spin" />
                {progressText}
              </span>
            ) : null}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => {
                if (copying) {
                  abortRef.current?.abort();
                } else {
                  closeCopyToResourceDialog();
                }
              }}
              className="kit-btn kit-btn-ghost"
              data-size="sm"
            >
              Cancel
            </button>
            {!conflictPath ? (
              <button
                type="button"
                disabled={!canSubmit}
                onClick={() => void runCopy("ask")}
                className="kit-btn kit-btn-primary"
                data-size="sm"
                data-testid="copy-to-resource-submit"
              >
                {copying ? "Copying…" : "Copy"}
              </button>
            ) : null}
          </div>
        </div>
      </div>
    </Dialog>
  );
}
