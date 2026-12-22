import React, { lazy, Suspense, useEffect, useState } from "react";
import { DownloadSimple } from "@phosphor-icons/react";
import { isAdeAvailable } from "../../lib/adeAvailability";
import { RECENT_PROJECTS_CHANGED_EVENT } from "../../lib/recentProjectsEvents";
import { rootAppStoreApi, useRootAppStore } from "../../state/appStore";
import { browserSettingsActions, useBrowserSettings } from "../chat/browser/browserSettings";
import { MODEL_REGISTRY } from "../../../shared/modelRegistry";
import { matchT3Model } from "../../../shared/t3Model";

const Dialog = lazy(() => import("./T3ImportDialog").then(module => ({ default: module.T3ImportDialog })));

function Review({ onClose }: { onClose: (roots: string[]) => void }) {
  const fontSize = useRootAppStore(state => state.terminalPreferences.fontSize);
  const setTerminal = useRootAppStore(state => state.setTerminalPreferences);
  const browser = useBrowserSettings();
  return <Dialog fontSize={fontSize} searchEngine={browser?.searchEngine} onClose={onClose}
    applyPreferences={async patch => {
      if (patch.searchEngine) {
        const current = await window.ade.builtInBrowser.browserSettings.get();
        if (current.searchEngine !== browser?.searchEngine) throw new Error("Search engine changed");
        await browserSettingsActions.set({ searchEngine: patch.searchEngine });
      }
      if (patch.fontSize) {
        if (rootAppStoreApi.getState().terminalPreferences.fontSize !== fontSize) throw new Error("Font size changed");
        setTerminal(previous => ({ ...previous, fontSize: patch.fontSize! }));
      }
      if (patch.favorites?.length) {
        const { addModelFavorites } = await import("../shared/ModelPicker/useModelFavorites");
        addModelFavorites(patch.favorites.flatMap(favorite => matchT3Model(favorite, MODEL_REGISTRY)?.modelId ?? []));
      }
    }} />;
}

export function T3ImportEntry({ onboarding = false, disabled, onImported }: {
  onboarding?: boolean;
  disabled?: boolean;
  onImported?: (roots: string[]) => void;
}) {
  const [available, setAvailable] = useState(!onboarding);
  const [open, setOpen] = useState(false);
  const bridge = window.ade?.app?.t3Import;
  useEffect(() => {
    if (!onboarding || !isAdeAvailable(bridge)) return;
    void bridge({ action: "detect" }).then(result => setAvailable(result.kind === "detected" && result.found)).catch(() => {});
  }, [bridge, onboarding]);
  if (!available || !isAdeAvailable(bridge)) return null;
  return <>
    <button
      type="button"
      className={onboarding ? "ade-fr-add ade-fr-add--end" : "ade-modern-btn"}
      data-size={onboarding ? undefined : "sm"}
      aria-haspopup="dialog"
      disabled={disabled || open}
      onClick={() => setOpen(true)}
    >
      {onboarding && <DownloadSimple size={14} aria-hidden />}
      {open ? "Opening…" : onboarding ? "Import from T3 Code" : "Review import…"}
    </button>
    {open && <Suspense fallback={null}><Review onClose={roots => {
      setOpen(false);
      if (roots.length) {
        window.dispatchEvent(new Event(RECENT_PROJECTS_CHANGED_EVENT));
        onImported?.(roots);
      }
    }} /></Suspense>}
  </>;
}
