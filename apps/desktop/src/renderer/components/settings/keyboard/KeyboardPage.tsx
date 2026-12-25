import { useMemo } from "react";
import type { KeybindingsSnapshot } from "../../../../shared/types";
import { readKeybindingsSnapshot } from "../../../lib/keybindingStore";
import { isWebClientMode } from "../../../lib/webClientMode";
import { useAppStore } from "../../../state/appStore";
import { useQuickSlotsStore } from "../../../quickSlots/quickSlotsStore";
import { ModernRows, ModernSection } from "../primitives";
import { CaptureGestureSection } from "../CaptureGestureSection";
import { currentKeyboardPlatform, useShortcutNotes } from "./keyboardParts";
import { QuickSlotsCards } from "./QuickSlotsCards";
import { ShortcutsCard } from "./ShortcutsCard";
import { QuickPromptSection } from "./QuickPromptSection";
import "./keyboardPage.css";

/**
 * Settings › Keyboard: keys that work across the whole computer, then app
 * shortcuts, Quick slots, and the rest under More. One page, because a chord
 * can only mean one thing: the shortcut list flags a chord a Quick slot would
 * take first, and Quick slot options name the shortcuts its leader hides.
 */
export function KeyboardPage() {
  const platform = useMemo(currentKeyboardPlatform, []);
  const web = isWebClientMode();
  const snapshot: KeybindingsSnapshot = useAppStore((state) => state.keybindings) ?? readKeybindingsSnapshot();
  const leader = useQuickSlotsStore((state) => state.leader);
  const notes = useShortcutNotes(snapshot, leader, platform, web);

  return (
    <div
      id="keyboard"
      data-settings-anchor="keyboard"
      className="ade-settings-stack ade-kbp-page"
    >
      <ModernSection group="Keys that work everywhere" title="Keys that work everywhere">
        <ModernRows>
          <QuickPromptSection snapshot={snapshot} platform={platform} web={web} leader={leader} />
          <CaptureGestureSection web={web} />
        </ModernRows>
      </ModernSection>
      <ShortcutsCard snapshot={snapshot} notes={notes} platform={platform} web={web} leader={leader} />
      <QuickSlotsCards snapshot={snapshot} platform={platform} />
    </div>
  );
}
