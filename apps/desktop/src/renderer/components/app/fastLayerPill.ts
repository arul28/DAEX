import { isFastLayerUpdateKind, type AutoUpdateSnapshot, type UpdateInstallImpact } from "../../../shared/types";

/**
 * Gear 2 of the fast-layer update UX: what the top-bar pill says while a
 * signed fast layer is ready and the person is working. Nothing is hidden:
 * when the update must wait, the pill stays visible, dimmed, and says why.
 */
export type FastLayerPillState = {
  label: string;
  /** Dimmed: the main click does nothing until the reason clears. */
  waiting: boolean;
  /** Secondary "Apply anyway" (running chats and terminals restart). */
  canApplyAnyway: boolean;
  title: string;
};

export function isFastLayerUpdate(snapshot: Pick<AutoUpdateSnapshot, "updateKind">): boolean {
  return isFastLayerUpdateKind(snapshot.updateKind);
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

export function fastLayerPillState(
  snapshot: Pick<AutoUpdateSnapshot, "updateKind" | "version">,
  impact: Pick<UpdateInstallImpact, "chats" | "terminals" | "cliSessions" | "unsavedEditors" | "voiceDictationActive"> | null,
): FastLayerPillState {
  const rendererOnly = snapshot.updateKind === "layer_renderer_only";
  const version = snapshot.version ? `v${snapshot.version}` : "the update";
  const unsaved = impact?.unsavedEditors ?? 0;
  if (unsaved > 0) {
    return {
      label: `Save ${plural(unsaved, "file", "files")} first`,
      waiting: true,
      canApplyAnyway: false,
      title: `${version} is ready. Save your open files first: the update would discard unsaved edits.`,
    };
  }
  if (impact?.voiceDictationActive) {
    return {
      label: "Waits for dictation",
      waiting: true,
      canApplyAnyway: false,
      title: `${version} is ready. It applies once dictation stops.`,
    };
  }
  if (rendererOnly) {
    return {
      label: "Reload to update",
      waiting: false,
      canApplyAnyway: false,
      title: `Reload the window to use ${version}. Chats, terminals and the background service keep running.`,
    };
  }
  const chats = impact?.chats.length ?? 0;
  const terminals = (impact?.terminals ?? 0) + (impact?.cliSessions ?? 0);
  if (chats > 0 || terminals > 0) {
    const parts = [
      ...(chats > 0 ? [`Waits for ${plural(chats, "running chat", "running chats")}`] : ["Waits"]),
      ...(terminals > 0 ? ["terminals restart"] : []),
    ];
    return {
      label: parts.join(" · "),
      waiting: true,
      canApplyAnyway: true,
      title: `${version} is ready and applies in about 3 seconds once work stops. Apply anyway restarts running chats and terminals; chats continue afterwards.`,
    };
  }
  return {
    label: "Apply update (~3 s)",
    waiting: false,
    canApplyAnyway: false,
    title: `Apply ${version}. It takes about 3 seconds, and your windows and tabs stay as they are.`,
  };
}
