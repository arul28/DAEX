import React, { useState } from "react";
import { Code, Eye } from "@phosphor-icons/react";
import { COLORS } from "../../../lanes/laneDesignTokens";
import { SourceCodeViewer } from "./CodeViewer";
import type { ViewerProps } from "./types";
import { ViewerModeToggleButton } from "./ViewerModeToggle";
import { readViewerMode, rememberViewerMode } from "./viewerModeMemory";
import { retryableLazy } from "../../../../lib/retryableLoad";

// Document-grade markdown renderer (react-markdown + remark-gfm
// + rehype-raw/sanitize, styled headings/tables/code, shiki, mermaid). Lazy-loaded
// so its mermaid dependency stays out of the main bundle; a failed load is
// tried again by the viewer boundary's "Try again".
const RENDERING = <div className="px-6 py-4 text-xs" style={{ color: COLORS.textDim }}>Rendering markdown…</div>;
const RichMarkdown = retryableLazy(() => import("./RichMarkdown").then((m) => m.RichMarkdown), RENDERING);

type Mode = "preview" | "source";

/** Markdown viewer with a code↔preview toggle. Source uses the full code editor
 *  (editable immediately, model-backed — Cmd+S saves); preview renders unsaved
 *  edits when the buffer is dirty, else the authoritative file payload. */
export function MarkdownViewer(props: ViewerProps) {
  const { registry, tab, content } = props;
  const [mode, setModeState] = useState<Mode>(() => readViewerMode<Mode>(tab.id, "preview"));
  const setMode = (next: Mode) => {
    rememberViewerMode(tab.id, next);
    setModeState(next);
  };

  // Preview shows unsaved edits from a dirty model; a clean model is ignored
  // because external edits reload `content`, not the parked model, so a clean
  // model may be stale.
  const liveText = mode === "preview" && registry.isDirty(tab.id) ? registry.getValue(tab.id) : null;
  const previewText = mode === "preview" ? liveText ?? content.content : "";

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col">
      <div className="flex shrink-0 items-center gap-1 border-b px-2 py-1" style={{ borderColor: COLORS.border }}>
        <ViewerModeToggleButton active={mode === "preview"} onClick={() => setMode("preview")} icon={<Eye size={14} />} label="Preview" />
        <ViewerModeToggleButton active={mode === "source"} onClick={() => setMode("source")} icon={<Code size={14} />} label="Source" />
      </div>
      <div className="min-h-0 min-w-0 flex-1 overflow-auto">
        {mode === "source" ? (
          <SourceCodeViewer {...props} />
        ) : (
          // break-words so long inline code / URLs wrap to the pane instead of clipping
          <div className="min-w-0 break-words [&_pre]:overflow-x-auto" style={{ maxWidth: "100%" }}>
            <RichMarkdown
              source={previewText}
              className="px-6 py-4"
              workspaceId={props.workspaceId}
              filePath={tab.path}
              files={props.files}
            />
          </div>
        )}
      </div>
    </div>
  );
}
