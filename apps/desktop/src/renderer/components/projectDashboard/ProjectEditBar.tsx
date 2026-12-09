import { useRef } from "react";
import { Check, Plus, SlidersHorizontal } from "@phosphor-icons/react";
import { useProjectDashboardStore } from "./projectDashboardLayout";
import { PageSettingsPopover } from "./PageSettingsPopover";

/** Edit mode's three tools, in the page's top corner: Add widget, Page settings, Done. */
export function ProjectEditBar({
  settingsOpen,
  onSettingsOpenChange,
  onOpenGallery,
}: {
  settingsOpen: boolean;
  onSettingsOpenChange: (open: boolean) => void;
  onOpenGallery: () => void;
}) {
  const setEditing = useProjectDashboardStore((s) => s.setEditing);
  const settingsRef = useRef<HTMLButtonElement | null>(null);
  return (
    <div className="pd-edit-bar" role="toolbar" aria-label="Edit this page">
      <button type="button" className="pd-action" onClick={onOpenGallery}>
        <Plus size={14} aria-hidden />
        <span>Add widget</span>
      </button>
      <button ref={settingsRef} type="button" className="pd-action" aria-haspopup="dialog" aria-expanded={settingsOpen} onClick={() => onSettingsOpenChange(!settingsOpen)}>
        <SlidersHorizontal size={14} aria-hidden />
        <span>Page settings</span>
      </button>
      <button
        type="button"
        className="pd-action"
        data-primary=""
        onClick={() => {
          onSettingsOpenChange(false);
          setEditing(false);
        }}
      >
        <Check size={14} weight="bold" aria-hidden />
        <span>Done</span>
      </button>
      {settingsOpen ? <PageSettingsPopover anchorRef={settingsRef} onClose={() => onSettingsOpenChange(false)} /> : null}
    </div>
  );
}
