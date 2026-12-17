import { useSyncExternalStore } from "react";
import type { OpenProjectBinding } from "../../../../shared/types/core";

export type CopyToResourceRequest = {
  /** Machine that owns the source file/folder. */
  sourcePin: OpenProjectBinding;
  sourceWorkspaceId: string;
  /** Workspace-relative forward-slash path on the source machine. */
  sourcePath: string;
  isDirectory?: boolean;
  /** Optional human label for where the item comes from (e.g. "MacBook Pro · main"). */
  sourceLabel?: string;
};

let currentRequest: CopyToResourceRequest | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

export function openCopyToResourceDialog(request: CopyToResourceRequest): void {
  currentRequest = request;
  emit();
}

export function closeCopyToResourceDialog(): void {
  if (!currentRequest) return;
  currentRequest = null;
  emit();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getSnapshot(): CopyToResourceRequest | null {
  return currentRequest;
}

export function useCopyToResourceRequest(): CopyToResourceRequest | null {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
