import React from "react";
import { Banner, type BannerModel } from "../../../ui/notice";
import { captureError } from "../../../../../shared/sentry/capture";
import { ContainedRenderBoundary } from "../../../app/ContainedRenderBoundary";
import type { ViewerKind } from "../editorGroupsStore";

/**
 * A viewer that fails to draw (a damaged file, an editor that did not load)
 * shows its own message, with "Try again", instead of taking the page or the
 * viewer around it with it.
 */
export function ViewerCrashBoundary({ resetKey, title, kind, children }: {
  resetKey: string;
  title: string;
  kind: ViewerKind;
  children: React.ReactNode;
}) {
  return (
    <ContainedRenderBoundary
      resetKey={resetKey}
      containChunkFailures
      onCrash={(error, componentStack) => {
        captureError(error, {
          fingerprint: ["files-viewer", "render-crash", kind],
          tags: { area: "files_viewer", viewer: kind },
          extra: { componentStack },
          level: "error",
          handled: true,
        });
      }}
      fallback={(error, retry) => (
        <CenteredBanner
          model={{
            id: "files-viewer-render-error",
            tone: "error",
            title: `Couldn't show ${title}`,
            // The error's own text is written for developers: it goes in the report.
            detail: "The viewer stopped while drawing this file.",
            actions: [{ label: "Try again", onClick: retry }],
            // Closing the message draws the viewer again, rather than leaving an empty pane.
            dismiss: { onDismiss: retry },
            report: {
              surface: "files_viewer",
              code: `render_crash_${kind}`,
              technicalDetail: error instanceof Error ? error.message : String(error),
            },
          }}
        />
      )}
    >
      {children}
    </ContainedRenderBoundary>
  );
}

export function CenteredBanner({ model }: { model: BannerModel }) {
  return (
    <div className="flex h-full items-center justify-center p-6">
      <Banner layout="inline" style={{ maxWidth: 480 }} model={model} />
    </div>
  );
}
