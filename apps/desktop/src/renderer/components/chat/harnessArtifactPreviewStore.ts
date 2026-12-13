import { useSyncExternalStore } from "react";
import type { OpenProjectBinding } from "../../../shared/types";

export type HarnessArtifactPreviewRequest = {
  path: string;
  sessionId?: string | null;
  workspaceId: string | null;
  pin?: OpenProjectBinding | null;
  line?: number;
};

let currentRequest: HarnessArtifactPreviewRequest | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

export function openHarnessArtifactPreview(request: HarnessArtifactPreviewRequest): void {
  currentRequest = request;
  emit();
}

export function closeHarnessArtifactPreview(): void {
  if (!currentRequest) return;
  currentRequest = null;
  emit();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getSnapshot(): HarnessArtifactPreviewRequest | null {
  return currentRequest;
}

export function useHarnessArtifactPreviewRequest(): HarnessArtifactPreviewRequest | null {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
