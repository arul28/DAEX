import React, { useMemo, useState } from "react";
import { Code, Eye } from "@phosphor-icons/react";
import { buildHtmlPreviewDocument } from "../../../../lib/htmlPreviewDocument";
import { COLORS } from "../../../lanes/laneDesignTokens";
import { SourceCodeViewer } from "./CodeViewer";
import type { ViewerProps } from "./types";
import { ViewerModeToggleButton } from "./ViewerModeToggle";
import { readViewerMode, rememberViewerMode } from "./viewerModeMemory";

type Mode = "preview" | "source";

/** HTML viewer with an inert Preview and the normal editable Monaco source. */
export function HtmlViewer(props: ViewerProps) {
  const { registry, tab, content } = props;
  const [mode, setModeState] = useState<Mode>(() => readViewerMode<Mode>(tab.id, "preview"));
  const setMode = (next: Mode) => {
    rememberViewerMode(tab.id, next);
    setModeState(next);
  };

  const liveText = mode === "preview" && registry.isDirty(tab.id) ? registry.getValue(tab.id) : null;
  const previewDocument = useMemo(
    () => buildHtmlPreviewDocument(liveText ?? content.content),
    [content.content, liveText],
  );

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col">
      <div className="flex shrink-0 items-center gap-1 border-b px-2 py-1" style={{ borderColor: COLORS.border }}>
        <ViewerModeToggleButton active={mode === "preview"} onClick={() => setMode("preview")} icon={<Eye size={14} />} label="Preview" />
        <ViewerModeToggleButton active={mode === "source"} onClick={() => setMode("source")} icon={<Code size={14} />} label="Source" />
      </div>
      <div className="min-h-0 min-w-0 flex-1">
        {mode === "source" ? (
          <SourceCodeViewer {...props} />
        ) : (
          <iframe
            title={`Preview of ${tab.title}`}
            data-testid="files-html-preview"
            className="h-full w-full border-0 bg-white"
            sandbox=""
            referrerPolicy="no-referrer"
            loading="lazy"
            srcDoc={previewDocument}
          />
        )}
      </div>
    </div>
  );
}
