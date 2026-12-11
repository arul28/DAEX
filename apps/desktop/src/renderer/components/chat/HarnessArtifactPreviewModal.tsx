import React, { useEffect, useState } from "react";
import { Check, Copy, FileText } from "lucide-react";
import type { HarnessArtifactContent } from "../../../shared/harnessArtifactPaths";
import { Dialog } from "../ui/dialog";
import { ChatMarkdown } from "./chatMarkdown";
import { ipcErrorMessage } from "../../lib/format";
import {
  closeHarnessArtifactPreview,
  useHarnessArtifactPreviewRequest,
} from "./harnessArtifactPreviewStore";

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
  const [copied, setCopied] = useState(false);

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
    setCopied(false);

    const reader = window.ade?.files?.readHarnessArtifact;
    if (typeof reader !== "function") {
      setLoading(false);
      setError("Read-only artifact preview is not available in this runtime.");
      return;
    }

    void reader({ path: request.path }, request.pin ?? null).then(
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

  const displayTitle = artifact?.title ?? request.path.split(/[\\/]/).pop() ?? request.path;
  const displayPath = artifact?.path ?? request.path;

  const handleCopyPath = () => {
    void navigator.clipboard?.writeText(displayPath).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    }).catch(() => undefined);
  };

  return (
    <Dialog
      open={Boolean(request)}
      onOpenChange={(open) => {
        if (!open) closeHarnessArtifactPreview();
      }}
      title={displayTitle}
      description={displayPath}
      icon={<FileText className="h-4 w-4 text-muted-fg" />}
      size="lg"
      width="min(56rem, 92vw)"
      maxHeight="85vh"
      scrollBody
      headerExtra={(
        <div className="flex items-center gap-2">
          <span className="rounded bg-fg/[0.07] px-1.5 py-0.5 text-[10px] font-medium text-muted-fg">
            Read-only
          </span>
          <button
            type="button"
            onClick={handleCopyPath}
            className="inline-flex items-center gap-1 rounded-md border border-border/60 px-2 py-1 text-[11px] text-muted-fg transition hover:bg-fg/[0.06] hover:text-fg"
            title="Copy path"
          >
            {copied ? <Check className="h-3.5 w-3.5 text-emerald-500" /> : <Copy className="h-3.5 w-3.5" />}
            <span>{copied ? "Copied" : "Copy path"}</span>
          </button>
        </div>
      )}
    >
      <div data-testid="harness-artifact-preview-modal">
        {loading ? (
          <div className="py-10 text-center text-[12.5px] text-muted-fg">Loading artifact…</div>
        ) : error ? (
          <div className="rounded-lg border border-border/60 bg-fg/[0.03] px-3.5 py-3 text-[12.5px] text-muted-fg">
            {error}
          </div>
        ) : artifact ? (
          <div className="space-y-3">
            {artifact.truncated ? (
              <div className="rounded-md border border-border/60 bg-fg/[0.03] px-3 py-1.5 text-[11.5px] text-muted-fg">
                Showing the first 2 MB of this file.
              </div>
            ) : null}
            {artifact.kind === "markdown" ? (
              <div className="prose-sm max-w-none text-[13px] leading-relaxed text-fg">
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
