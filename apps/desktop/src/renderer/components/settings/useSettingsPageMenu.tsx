import React, { useCallback, useState } from "react";
import { LinkSimple } from "@phosphor-icons/react";

import { buildDeeplink } from "../../../shared/deeplinks";
import { copyTextToClipboard } from "../../lib/launchPromptClipboard";
import { showToast } from "../app/toast/toastStore";
import { ContextMenu } from "../ui/ContextMenu";
import type { SettingsTab } from "./settingsManifest";

/** The right-click menu of a Settings page, on its sidebar row or its title. */
export function useSettingsPageMenu(): { open: (event: React.MouseEvent, tab: SettingsTab) => void; menu: React.ReactNode } {
  const [at, setAt] = useState<{ x: number; y: number; tab: SettingsTab } | null>(null);
  const open = useCallback((event: React.MouseEvent, tab: SettingsTab) => {
    event.preventDefault();
    setAt({ x: event.clientX, y: event.clientY, tab });
  }, []);
  const close = useCallback(() => setAt(null), []);
  const menu = at ? (
    <ContextMenu
      menu={at}
      entries={[{ kind: "item", key: "link", label: "Copy link", icon: LinkSimple, onSelect: () => copyPageLink(at.tab) }]}
      onClose={close}
      label={at.tab.label}
      portal
    />
  ) : null;
  return { open, menu };
}

function copyPageLink(tab: SettingsTab): void {
  void copyTextToClipboard(buildDeeplink({ kind: "settings", entryId: tab.id })).then((ok) => {
    showToast(ok ? { tone: "success", title: "Copied link" } : { tone: "error", title: "Couldn't copy link" });
  });
}
