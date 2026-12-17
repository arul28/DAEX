import React, { useEffect, useState } from "react";
import { Check, Copy, FileText } from "@phosphor-icons/react";
import type { HarnessArtifactContent } from "../../../shared/harnessArtifactPaths";
import { Dialog } from "../ui/dialog";
import { ChatMarkdown } from "./chatMarkdown";
import { ipcErrorMessage } from "../../lib/format";
import {
  closeHarnessArtifactPreview,
  useHarnessArtifactPreviewRequest,
} from "./harnessArtifactPreviewStore";

/** "task_plan.md" -> "Task plan": a file name read as a title. */
function readableArtifactTitle(name: string): string {
  const base = name.replace(/\.(?:md|markdown|txt|json)$/i, "").replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim();
  if (!base || /\s/.test(name.trim())) return name.trim() || "Checklist";
  return base.charAt(0).toUpperCase() + base.slice(1);
}

/**
 * Read-only preview modal for AI harness markdown/text artifacts
 * (`~/.gemini/antigravity-cli/brain/<id>/*.md`, `~/.claude/plans/*.md`).
 * Works both for local chats and remote-machine chats via pinned `files.readHarnessArtifact`.
 */
export function HarnessArtifactPreviewModal() {
  const request = useHarnessArtifactPreviewRequest();
  const [loading, setLoading] = useState(false);
  const [artifact, setArtifact] = useState<HarnessArtifactContent | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copy, setCopy] = useState<"idle" | "copied" | "failed">("idle");

  useEffect(() => {
    if (!request) {
      setArtifact(null);
      setError(null);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    setArtifact(null);
    setCopy("idle");

    const reader = window.ade?.files?.readHarnessArtifact;
    if (typeof reader !== "function") {
      setLoading(false);
      setError("Read-only artifact preview is not available in this runtime.");
      return;
    }

    if (!request.pin || !request.workspaceId || !request.sessionId) {
      setLoading(false);
      setError("Open this artifact from its original project chat.");
      return;
    }
    void reader({ path: request.path, workspaceId: request.workspaceId, sessionId: request.sessionId }, request.pin).then(
      (result) => {
        if (cancelled) return;
        setArtifact(result);
        setLoading(false);
      },
      (cause: unknown) => {
        if (cancelled) return;
        setError(ipcErrorMessage(cause) || "Couldn't read that artifact.");
        setLoading(false);
      },
    );

    return () => {
      cancelled = true;
    };
  }, [request]);

  if (!request) return null;

  const displayTitle = readableArtifactTitle(artifact?.title ?? request.path.split(/[\\/]/).pop() ?? request.path);
  const displayPath = artifact?.path ?? request.path;

  const handleCopyPath = async () => {
    try {
      await navigator.clipboard.writeText(displayPath);
      setCopy("copied");
    } catch {
      setCopy("failed");
    }
  };

  return (
    <Dialog
      open={Boolean(request)}
      onOpenChange={(open) => {
        if (!open) closeHarnessArtifactPreview();
      }}
      title={displayTitle}
      icon={<FileText className="h-4 w-4 text-muted-fg" />}
      size="lg"
      width="min(56rem, 92vw)"
      maxHeight="85vh"
      scrollBody
      headerExtra={(
        <span className="rounded bg-fg/[0.07] px-1.5 py-0.5 text-[10px] font-medium text-muted-fg">
          Read-only
        </span>
      )}
    >
      <div data-testid="harness-artifact-preview-modal">
        {/* Where the file lives is a detail: the title says what it is. */}
        <details className="mb-3 text-[11.5px] text-muted-fg">
          <summary className="cursor-pointer select-none">File details</summary>
          <div className="mt-1.5 flex items-center gap-2">
            {copy === "failed" ? (
              <input readOnly value={displayPath} aria-label="Artifact path" autoFocus
                onFocus={(event) => event.target.select()} className="min-w-0 flex-1 select-text bg-transparent font-mono text-fg" />
            ) : (
              <span className="min-w-0 flex-1 truncate font-mono" dir="rtl" title={displayPath}>
                <bdi dir="ltr">{displayPath}</bdi>
              </span>
            )}
            <button
              type="button"
              onClick={handleCopyPath}
              className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border/60 px-2 py-1 text-[11px] text-muted-fg transition hover:bg-fg/[0.06] hover:text-fg"
              title="Copy path"
            >
              {copy === "copied" ? <Check className="h-3.5 w-3.5 text-emerald-500" /> : <Copy className="h-3.5 w-3.5" />}
              <span aria-live="polite">{copy === "copied" ? "Copied" : copy === "failed" ? "Couldn't copy — select it" : "Copy path"}</span>
            </button>
          </div>
        </details>
        {loading ? (
          <div className="py-10 text-center text-[12.5px] text-muted-fg">Loading artifact…</div>
        ) : error ? (
          <div className="rounded-lg border border-border/60 bg-fg/[0.03] px-3.5 py-3 text-[12.5px] text-muted-fg">
            {error}
          </div>
        ) : artifact ? (
          <div className="space-y-3 pb-4">
            {artifact.truncated ? (
              <div className="rounded-md border border-border/60 bg-fg/[0.03] px-3 py-1.5 text-[11.5px] text-muted-fg">
                Showing the first 2 MB of this file.
              </div>
            ) : null}
            {artifact.kind === "markdown" ? (
              <div className="mx-auto max-w-[72ch] text-[14px] leading-[1.6] text-fg">
                <ChatMarkdown>{artifact.content}</ChatMarkdown>
              </div>
            ) : (
              <pre className="m-0 whitespace-pre-wrap break-words font-mono text-[12px] leading-relaxed text-fg">
                {artifact.content}
              </pre>
            )}
          </div>
        ) : null}
      </div>
    </Dialog>
  );
}
