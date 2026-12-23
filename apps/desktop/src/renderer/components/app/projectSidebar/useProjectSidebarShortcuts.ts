import { useEffect, useMemo } from "react";
import type { KeybindingsSnapshot } from "../../../../shared/types";
import { createKeybindingIndex, getEffectiveBinding } from "../../../lib/keybindings";
import { isMacPlatform } from "../../../lib/platform";
import { getProjectSidebarPrefs, toggleProjectSidebarHidden } from "./projectSidebarPrefs";
import {
  PROJECT_SIDEBAR_TABS,
  PROJECT_SIDEBAR_TOGGLE_KEYBINDING,
  projectSidebarTabTarget,
  visibleProjectSidebarTabs,
} from "./projectSidebarTabs";
import { isImeComposing } from "../../../lib/imeComposition";

/**
 * True when the keystroke belongs to something that must keep it.
 *
 * Off macOS these are Ctrl chords, and a terminal sends Ctrl chords to the
 * shell (Ctrl+B is readline and the tmux prefix). On macOS the chord is ⌘,
 * which never reaches the pty, so the terminal does not need it. A modal dialog
 * keeps its keys everywhere: switching tabs behind it would be confusing.
 */
function keystrokeIsClaimed(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target.closest('[role="alertdialog"], [role="dialog"][aria-modal="true"]')) return true;
  if (!isMacPlatform() && target.closest(".xterm")) return true;
  return false;
}

/**
 * Window shortcuts for the project sidebar: Mod+1..5 open its tabs and Mod+B
 * shows or hides it. They follow the command palette's rule and work while a
 * text field has focus, but a handler that already used the chord (bold in the
 * PR markdown editor) wins because it calls `preventDefault` first.
 * `sidebarLocked` is set on Settings, which keeps the docked sidebar open, so
 * Mod+B is left alone there; the phone-width drawer still opens and closes.
 */
export function useProjectSidebarShortcuts(args: {
  enabled: boolean;
  projectRoot: string | null;
  keybindings: KeybindingsSnapshot | null;
  navigate: (path: string) => void;
  sidebarLocked?: boolean;
  hidePrs?: boolean;
}): void {
  const { enabled, projectRoot, keybindings, navigate, sidebarLocked = false, hidePrs = false } = args;

  const shortcutIndex = useMemo(() => {
    type SidebarAction = { kind: "toggle" } | { kind: "tab"; to: string };
    const entries: Array<{ binding: string; value: SidebarAction }> = [
      {
        binding: getEffectiveBinding(
          keybindings,
          PROJECT_SIDEBAR_TOGGLE_KEYBINDING.id,
          PROJECT_SIDEBAR_TOGGLE_KEYBINDING.fallback,
        ),
        value: { kind: "toggle" },
      },
      ...visibleProjectSidebarTabs(PROJECT_SIDEBAR_TABS, { hidePrs }).flatMap((tab) =>
        tab.keybinding
          ? [{
            binding: getEffectiveBinding(keybindings, tab.keybinding.id, tab.keybinding.fallback),
            value: { kind: "tab" as const, to: tab.to },
          }]
          : [],
      ),
    ];
    return createKeybindingIndex(entries);
  }, [hidePrs, keybindings]);

  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isImeComposing(event)) return;
      const hit = shortcutIndex.match(event);
      if (!hit) return;
      if (keystrokeIsClaimed(event.target)) return;
      if (hit.kind === "toggle") {
        if (sidebarLocked && !getProjectSidebarPrefs().drawer) return;
        event.preventDefault();
        if (!event.repeat) toggleProjectSidebarHidden();
        return;
      }
      event.preventDefault();
      if (event.repeat) return;
      navigate(projectSidebarTabTarget(hit.to, projectRoot));
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [enabled, navigate, projectRoot, shortcutIndex, sidebarLocked]);
}
