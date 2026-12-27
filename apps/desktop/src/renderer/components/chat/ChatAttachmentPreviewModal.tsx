import { Component, Suspense, lazy, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { CircleNotch, Clipboard, CopySimple, DownloadSimple, PencilSimple, X } from "@phosphor-icons/react";
import type { OpenProjectBinding } from "../../../shared/types/core";
import { createMonacoModelRegistry } from "../files/monacoModelRegistry";
import { EditorSaveProvider } from "../files/v2/EditorSaveProvider";
import { resolveLanguageId } from "../files/filePresentation";
import { createPinnedFilesApi } from "../files/v2/pinnedFilesApi";
import { noChatMachineError } from "./chatMachinePin";
import { editorTabId, type EditorTab } from "../files/v2/editorGroupsStore";
import { resolveViewerKind } from "../files/v2/viewerRegistry";
import { ViewerHost } from "../files/v2/ViewerHost";
import {
  resolveAttachmentWorkspaceTarget,
  type AttachmentViewerTarget,
} from "./attachmentViewerTarget";
import { Dialog } from "../ui/dialog";
import { Banner } from "../ui/notice";
import { dataUrlBytes, saveMediaAs } from "../ui/MediaLightbox";
import { openCopyToResourceDialog } from "../files/v2/copyToResourceStore";
import {
  basenameOfPath,
  canCopyFile,
  downloadRawBytes,
  formatTransferSourceLabel,
  runFileCopy,
  runWorkspaceDownload,
  showDownloadErrorToast,
  showDownloadSavedToast,
} from "../files/v2/fileTransfer";
import { useChatImageReader, useChatPaneScope } from "./agentChatApi";
import { useAppearanceStore } from "../../state/appearanceStore";
import { plainErrorText } from "../../lib/plainError";
import { BRAND } from "../../../shared/brand";
import { readAttachmentImageDataUrl } from "../../lib/attachmentImage";
import { base64ToBytes } from "../../lib/base64";
import { draftAttachmentImageMimeType } from "./draftAttachmentSources";
import { hydrateHeldAttachment, isHeldAttachmentPath } from "./heldChatAttachments";
import type { ChatAttachmentAnnotateCallbacks } from "./chatAttachmentAnnotationTypes";
import type { ImageAnnotatorSaveResult } from "./ImageAnnotator";

/**
 * The annotator (its engine, toolbar and canvas output) loads only when a
 * person presses Annotate, so the preview popup stays as light as it was.
 */
const ImageAnnotator = lazy(() => import("./ImageAnnotator").then((module) => ({ default: module.ImageAnnotator })));

const IMAGE_PATH_PATTERN = /\.(png|jpe?g|gif|webp|bmp|avif)$/i;
const HELD_TEXT_PATH_PATTERN = /\.(txt|md|markdown|json|jsonl|csv|tsv|log|xml|yaml|yml|toml|ini|env|sh|bash|zsh|ps1|bat|js|jsx|ts|tsx|mjs|cjs|py|rb|go|rs|java|kt|swift|c|cc|cpp|h|hpp|cs|php|html|css|scss|sql|graphql|diff|patch)$/i;
/** Cap held-text `<pre>` previews so multi-megabyte logs/CSVs don't stall chat layout. */
const MAX_HELD_TEXT_PREVIEW_BYTES = 200 * 1024;

function isHeldTextPreviewable(filename: string, mimeType: string | null): boolean {
  const mime = mimeType?.trim().toLowerCase() ?? "";
  if (mime.startsWith("text/") || mime === "application/json" || mime === "application/xml") return true;
  return HELD_TEXT_PATH_PATTERN.test(filename);
}

/** `shot.jpg` → `shot.png`: the annotator always writes a PNG. */
function annotatedFilename(title: string): string {
  const base = title.trim() || "image";
  const dot = base.lastIndexOf(".");
  const stem = dot > 0 ? base.slice(0, dot) : base;
  return `${stem}.png`;
}

type ResolveState =
  | { status: "loading" }
  | { status: "ready"; target: AttachmentViewerTarget }
  | { status: "held-image"; dataUrl: string }
  | { status: "held-text"; text: string; truncatedFromBytes: number | null }
  | { status: "held-info"; message: string }
  | { status: "error"; message: string };

/**
 * A staged or sent chat attachment, opened full-size with the Files tab's own
 * viewer platform.
 *
 * Reuse, not a fork: the viewer is chosen by `resolveViewerKind` and rendered
 * by `ViewerHost`, so a PDF, a CSV, a video, an office document and a source
 * file all render here exactly as they do in Files, and a viewer added there
 * shows up here with no change. The only thing this component owns is the
 * dialog chrome and locating the attachment inside a workspace.
 *
 * Editing is deliberately out of scope. `ViewerHost` derives `readOnly` from
 * whether the payload round-trips as text, so a code or markdown attachment
 * would technically be writable; the popup never surfaces a save affordance and
 * an attachment is a snapshot the user handed to an agent, not a project file.
 */
export function ChatAttachmentPreviewModal({
  attachmentPath,
  title,
  pin,
  fallbackImageDataUrl,
  openOutsideWorkspaceHere = false,
  annotation = null,
  initialAnnotate = false,
  onClose,
}: {
  attachmentPath: string;
  title: string;
  pin: OpenProjectBinding | null;
  /**
   * Preview bytes the chip already holds for an image attachment. Used only
   * when workspace resolution fails — an attachment staged with no project
   * open lands in system temp, outside every workspace, and would otherwise
   * lose a preview that used to work.
   */
  fallbackImageDataUrl?: string | null;
  /**
   * The chat runs on this computer (`chatRunsOnThisComputer`), so a file
   * outside every workspace (an agent's temp folder) may open as a loose
   * folder of this disk (`files.openExternalPath`). Never set for a chat on
   * another machine: that path names a file over there.
   */
  openOutsideWorkspaceHere?: boolean;
  /**
   * Set for a staged image the user can still change: the header gets an
   * Annotate button that opens the image annotator in this popup. Saving
   * swaps the shown image for the marked-up one in place.
   */
  annotation?: ChatAttachmentAnnotateCallbacks | null;
  /** Open straight into the annotator (the tile's pencil). Ignored without `annotation`. */
  initialAnnotate?: boolean;
  onClose: () => void;
}) {
  // No known computer: the preview says so instead of reading.
  const files = useMemo(() => (pin ? createPinnedFilesApi(pin) : null), [pin]);
  const theme = useAppearanceStore((s) => s.theme);
  const registryRef = useRef(createMonacoModelRegistry());
  const containerRef = useRef<HTMLDivElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const [state, setState] = useState<ResolveState>({ status: "loading" });
  const [annotating, setAnnotating] = useState(false);
  // The marked-up picture, shown in place of the file as soon as it is saved,
  // so the edit shows at once instead of after the re-staged file is read.
  const [editedImageUrl, setEditedImageUrl] = useState<string | null>(null);
  // Bumped on save and revert so the viewer reads the attachment afresh.
  const [viewerEpoch, setViewerEpoch] = useState(0);
  const [downloading, setDownloading] = useState(false);
  const chatImageReader = useChatImageReader();

  // A personal chat's files are in its own store, not in any project
  // workspace, and with no project open there is no file service to ask.
  const personalChat = useChatPaneScope() != null;

  useEffect(() => {
    let cancelled = false;
    if (isHeldAttachmentPath(attachmentPath)) {
      setState({ status: "loading" });
      void hydrateHeldAttachment(attachmentPath).then((entry) => {
        if (cancelled) return;
        if (!entry) {
          setState({ status: "error", message: "This file is kept on this device until you send, and its bytes are no longer available. Remove it and attach it again." });
          return;
        }
        const mime = entry.mimeType?.trim().toLowerCase() ?? "";
        if (mime.startsWith("image/") || IMAGE_PATH_PATTERN.test(entry.filename)) {
          const imageMime = mime.startsWith("image/") ? mime : draftAttachmentImageMimeType(entry.filename);
          setState({ status: "held-image", dataUrl: `data:${imageMime};base64,${entry.data}` });
          return;
        }
        if (isHeldTextPreviewable(entry.filename, entry.mimeType)) {
          const allBytes = base64ToBytes(entry.data);
          const truncated = allBytes.byteLength > MAX_HELD_TEXT_PREVIEW_BYTES;
          const slice = truncated ? allBytes.subarray(0, MAX_HELD_TEXT_PREVIEW_BYTES) : allBytes;
          const text = new TextDecoder("utf-8", { fatal: false }).decode(slice);
          setState({ status: "held-text", text, truncatedFromBytes: truncated ? allBytes.byteLength : null });
          return;
        }
        setState({ status: "held-info", message: "This file is kept on this device until you send and will be uploaded when you press Send." });
      }).catch((error: unknown) => {
        if (cancelled) return;
        setState({ status: "error", message: plainErrorText(error, `${BRAND.NAME} couldn't open the attachment.`) });
      });
      return () => {
        cancelled = true;
      };
    }
    if (personalChat) {
      setState({ status: "error", message: "This attachment can't be previewed in this chat." });
      return undefined;
    }
    setState({ status: "loading" });
    // `Promise.resolve().then` so a bridge that throws synchronously (no
    // `window.ade.files` at all) becomes the same error state as a rejected
    // read, instead of escaping the effect and taking the transcript down.
    Promise.resolve()
      .then(() => {
        if (!files) throw noChatMachineError();
        return files.listWorkspaces({});
      })
      .then(async (workspaces) => {
        if (cancelled) return;
        const target = resolveAttachmentWorkspaceTarget(attachmentPath, workspaces)
          ?? (openOutsideWorkspaceHere ? await openHereOutsideWorkspaces(attachmentPath) : null);
        if (cancelled) return;
        if (!target) {
          setState({
            status: "error",
            message: openOutsideWorkspaceHere
              ? "This file is outside every open workspace, so it can't be previewed here."
              : "This attachment is outside every open workspace, so it can't be previewed here.",
          });
          return;
        }
        setState({ status: "ready", target });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setState({
          status: "error",
          message: plainErrorText(error, `${BRAND.NAME} couldn't open the attachment.`),
        });
      });
    return () => {
      cancelled = true;
    };
  }, [files, attachmentPath, personalChat, openOutsideWorkspaceHere]);

  const registry = registryRef.current;
  // The popup owns its Monaco models; nothing else shares this registry, so
  // closing it must free them or every preview leaks one model per file.
  useEffect(() => () => registry.disposeAll(), [registry]);

  const tab: EditorTab | null = useMemo(() => {
    if (state.status !== "ready") return null;
    const { workspaceId, relativePath } = state.target;
    return {
      id: editorTabId(workspaceId, relativePath),
      workspaceId,
      laneId: null,
      path: relativePath,
      title,
      viewerKind: resolveViewerKind({ path: relativePath }),
      languageId: resolveLanguageId(relativePath),
      preview: true,
      pinned: false,
    };
  }, [state, title]);

  const isImage = tab?.viewerKind === "image"
    || state.status === "held-image"
    || Boolean(fallbackImageDataUrl)
    || Boolean(editedImageUrl)
    || IMAGE_PATH_PATTERN.test(attachmentPath);
  const canAnnotate = Boolean(annotation) && isImage;

  useEffect(() => {
    if (initialAnnotate && annotation) setAnnotating(true);
    // Only the first open decides; a later prop change must not reopen it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The pixels the annotator draws on: the latest edit, else the held or tile
  // bytes already in memory, else a read on the attachment's own machine. The
  // annotator calls this once per open (or Retry) and owns the loading and
  // error states.
  const loadAnnotationSource = async (): Promise<string> => {
    const known = editedImageUrl ?? (state.status === "held-image" ? state.dataUrl : null) ?? fallbackImageDataUrl;
    if (known) return known;
    const result = await readAttachmentImageDataUrl(attachmentPath, pin, { reader: chatImageReader });
    return result.dataUrl;
  };

  const saveAnnotation = async (result: ImageAnnotatorSaveResult) => {
    if (!annotation) throw new Error("This attachment can no longer be changed.");
    await annotation.onSave({
      data: result.data,
      mimeType: result.mimeType,
      filename: annotatedFilename(title),
      originalDataUrl: result.originalDataUrl,
    });
    setEditedImageUrl(`data:${result.mimeType};base64,${result.data}`);
    setViewerEpoch((n) => n + 1);
    setAnnotating(false);
  };

  const revertAnnotation = async () => {
    if (!annotation?.onRevertToOriginal) return;
    await annotation.onRevertToOriginal();
    setEditedImageUrl(null);
    setViewerEpoch((n) => n + 1);
    setAnnotating(false);
  };

  const stopAnnotating = () => setAnnotating(false);

  // Leaving the annotator (Done, Revert, Cancel) hands focus back to Close,
  // once Close is rendered again: it is `hidden` while annotating, and a
  // hidden button can't take focus.
  const wasAnnotatingRef = useRef(annotating);
  useEffect(() => {
    const was = wasAnnotatingRef.current;
    wasAnnotatingRef.current = annotating;
    if (was && !annotating) closeButtonRef.current?.focus({ preventScroll: true });
  }, [annotating]);

  // Escape closes — but a viewer that answers Escape itself (Monaco's find
  // widget) stops it at its own node, so the close listens where the viewer
  // can stop it: on the way back up through this dialog's React tree. The
  // shared Dialog's document-level Escape only closes when the key did not
  // start inside the viewer area.
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Escape") return;
    // The annotator answers its own Escape (finish a label, leave a crop,
    // ask before discarding marks); the popup never closes under it. An
    // Escape it left alone (its code still loading, nothing marked yet) goes
    // back to the preview.
    if (annotating) {
      event.stopPropagation();
      stopAnnotating();
      return;
    }
    event.stopPropagation();
    onClose();
  };

  const canDownloadAttachment =
    (state.status === "ready" && Boolean(files))
    || state.status === "held-image"
    || state.status === "held-text"
    || state.status === "held-info"
    || Boolean(editedImageUrl)
    || Boolean(fallbackImageDataUrl);

  const canCopyToResource = state.status === "ready" && Boolean(files);

  const handleDownload = async () => {
    if (downloading) return;
    const fileName = basenameOfPath(attachmentPath, title || "download");
    if (editedImageUrl) {
      saveMediaAs(editedImageUrl, annotatedFilename(fileName));
      return;
    }
    if (isHeldAttachmentPath(attachmentPath)) {
      setDownloading(true);
      try {
        // Always hydrate the full original bytes so >200 KB held text and held
        // PDFs/binaries download completely instead of using truncated previews.
        const entry = await hydrateHeldAttachment(attachmentPath);
        if (!entry) {
          throw new Error("The staged file bytes are no longer available on this device.");
        }
        const result = await downloadRawBytes({
          bytes: base64ToBytes(entry.data),
          fileName: entry.filename || fileName,
          mimeType: entry.mimeType ?? undefined,
        });
        if (!result.canceled) showDownloadSavedToast(result);
      } catch (err) {
        showDownloadErrorToast(fileName, err);
      } finally {
        setDownloading(false);
      }
      return;
    }
    if (state.status === "ready" && files) {
      setDownloading(true);
      try {
        await runWorkspaceDownload({
          files,
          workspaceId: state.target.workspaceId,
          path: state.target.relativePath,
          fileName,
        });
      } finally {
        setDownloading(false);
      }
      return;
    }
    if (fallbackImageDataUrl) {
      saveMediaAs(fallbackImageDataUrl, fileName);
    }
  };

  // The same file Download saves, in the same order of preference.
  const handleCopyFile = () => {
    const fileName = basenameOfPath(attachmentPath, title || "download");
    void runFileCopy(async () => {
      if (editedImageUrl) {
        return { bytes: dataUrlBytes(editedImageUrl), fileName: annotatedFilename(fileName) };
      }
      if (isHeldAttachmentPath(attachmentPath)) {
        const entry = await hydrateHeldAttachment(attachmentPath);
        if (!entry) throw new Error("The staged file bytes are no longer available on this device.");
        return { bytes: base64ToBytes(entry.data), fileName: entry.filename || fileName };
      }
      if (state.status === "ready" && files) {
        return {
          files,
          workspaceId: state.target.workspaceId,
          path: state.target.relativePath,
          fileName,
        };
      }
      // A just-staged image previews from a `blob:` URL, which the CSP keeps
      // unreadable here: read the staged file on its own machine instead.
      const dataUrl = fallbackImageDataUrl?.startsWith("data:")
        ? fallbackImageDataUrl
        : (await readAttachmentImageDataUrl(attachmentPath, pin, { reader: chatImageReader })).dataUrl;
      return { bytes: dataUrlBytes(dataUrl), fileName };
    });
  };

  const handleCopyToResource = () => {
    if (state.status !== "ready" || !files) return;
    openCopyToResourceDialog({
      sourcePin: files.pin,
      sourceWorkspaceId: state.target.workspaceId,
      sourcePath: state.target.relativePath,
      isDirectory: false,
      sourceLabel: formatTransferSourceLabel(files.pin),
    });
  };

  // Scroll lock, focus trap and focus return are the Dialog's.
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={title}
      hideHeader
      testId="chat-attachment-preview"
      // While annotating, a stray Escape or a click on the scrim must not
      // throw away marks: only the annotator's own Cancel and Done leave.
      dismissible={!annotating}
      // Mounted inside the attachment chip: clicks in the viewer never reach it.
      stopClickPropagation
      width="min(92vw, 1200px)"
      height="min(85vh, 900px)"
      bodyPadding={false}
      scrollBody={false}
      bodyStyle={{ display: "flex", flexDirection: "column" }}
      // Viewers render for this dark surface in every theme.
      panelStyle={{ background: "var(--surface-1, #111)", borderRadius: 6 }}
      initialFocusRef={closeButtonRef}
      onEscapeKeyDown={(event) => {
        if (annotating || containerRef.current?.contains(event.target as Node)) {
          // Let it reach the viewer first; `handleKeyDown` closes after.
          event.preventDefault();
          return;
        }
        event.stopPropagation();
      }}
    >
      <div ref={containerRef} className="flex min-h-0 flex-1 flex-col" onKeyDown={handleKeyDown}>
        <div className="flex shrink-0 items-center gap-2 border-b border-fg/8 px-3 py-2">
          <span className="min-w-0 flex-1 truncate text-[11px] text-fg/80" title={attachmentPath}>
            {title}
          </span>
          {canAnnotate && !annotating ? (
            <button
              type="button"
              className="kit-btn kit-btn-ghost shrink-0"
              data-size="sm"
              title="Draw, label, blur or crop this image"
              data-testid="chat-attachment-annotate"
              onClick={() => setAnnotating(true)}
            >
              <PencilSimple size={12} weight="bold" />
              Annotate
            </button>
          ) : null}
          {canDownloadAttachment && !annotating ? (
            <button
              type="button"
              disabled={downloading}
              className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded border border-fg/10 bg-black/40 text-white/75 transition-colors hover:bg-black hover:text-white disabled:opacity-45"
              title="Download…"
              aria-label="Download file"
              data-testid="chat-attachment-download"
              onClick={() => void handleDownload()}
            >
              {downloading ? <CircleNotch size={13} className="animate-spin" /> : <DownloadSimple size={13} weight="bold" />}
            </button>
          ) : null}
          {canDownloadAttachment && !annotating && canCopyFile() ? (
            <button
              type="button"
              className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded border border-fg/10 bg-black/40 text-white/75 transition-colors hover:bg-black hover:text-white"
              title="Copy file"
              aria-label="Copy file"
              data-testid="chat-attachment-copy-file"
              onClick={handleCopyFile}
            >
              <Clipboard size={13} weight="bold" />
            </button>
          ) : null}
          {canCopyToResource && !annotating ? (
            <button
              type="button"
              className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded border border-fg/10 bg-black/40 text-white/75 transition-colors hover:bg-black hover:text-white"
              title="Copy to another computer or lane…"
              aria-label="Copy to another computer or lane"
              data-testid="chat-attachment-copy-to"
              onClick={handleCopyToResource}
            >
              <CopySimple size={13} weight="bold" />
            </button>
          ) : null}
          <button
            ref={closeButtonRef}
            hidden={annotating}
            type="button"
            className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded border border-fg/10 bg-black/40 text-white/75 transition-colors hover:bg-black hover:text-white"
            title="Close"
            aria-label="Close"
            onClick={onClose}
          >
            <X size={13} weight="bold" />
          </button>
        </div>
        <div className={annotating ? "flex min-h-0 flex-1 flex-col" : "min-h-0 flex-1"}>
          {(() => {
            if (annotating && annotation) {
              return (
                <AnnotatorErrorBoundary onBack={stopAnnotating}>
                  <Suspense
                    fallback={(
                      <Centered>
                        <span className="flex flex-col items-center gap-3">
                          <span>Opening {title}…</span>
                          <button type="button" className="kit-btn kit-btn-ghost" data-size="sm" onClick={stopAnnotating}>
                            Cancel
                          </button>
                        </span>
                      </Centered>
                    )}
                  >
                    <ImageAnnotator
                      loadImageDataUrl={loadAnnotationSource}
                      title={title}
                      canRevertToOriginal={annotation.canRevertToOriginal === true}
                      onSave={saveAnnotation}
                      onRevertToOriginal={annotation.onRevertToOriginal ? revertAnnotation : undefined}
                      onCancel={stopAnnotating}
                    />
                  </Suspense>
                </AnnotatorErrorBoundary>
              );
            }
            if (editedImageUrl) {
              return <PreviewImage src={editedImageUrl} alt={title} testId="chat-attachment-annotated-image" />;
            }
            if (state.status === "loading") return <Centered>Opening {title}…</Centered>;
            if (state.status === "held-image") return <PreviewImage src={state.dataUrl} alt={title} />;
            if (state.status === "held-text") {
              return (
                <div className="flex h-full min-h-0 flex-col">
                  {state.truncatedFromBytes != null ? (
                    <div className="shrink-0 border-b border-fg/8 bg-fg/[0.03] px-4 py-1.5 text-[11px] text-fg/60">
                      Showing the first {Math.round(MAX_HELD_TEXT_PREVIEW_BYTES / 1024)} KB of {Math.max(1, Math.round(state.truncatedFromBytes / 1024)).toLocaleString()} KB. The full file will be sent.
                    </div>
                  ) : null}
                  <pre className="min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-words p-4 font-mono text-[12px] leading-relaxed text-fg/85">
                    {state.text}
                  </pre>
                </div>
              );
            }
            if (state.status === "held-info") return <Centered>{state.message}</Centered>;
            if (state.status === "error") {
              return fallbackImageDataUrl
                ? <PreviewImage src={fallbackImageDataUrl} alt={title} />
                : <Centered tone="danger">{state.message}</Centered>;
            }
            if (tab && files) {
              return (
                <EditorSaveProvider files={files} registry={registry}>
                  <ViewerHost
                    key={viewerEpoch}
                    workspaceId={state.target.workspaceId}
                    files={files}
                    rootPath={state.target.rootPath}
                    tab={tab}
                    theme={theme}
                    registry={registry}
                  />
                </EditorSaveProvider>
              );
            }
            return null;
          })()}
        </div>
      </div>
    </Dialog>
  );
}

/**
 * A file of this disk outside every workspace, as the loose folder the Files
 * tab opens for a Finder path. Null when it cannot be opened (gone, a folder,
 * no external-files support in this runtime). Local only: see the prop.
 */
async function openHereOutsideWorkspaces(path: string): Promise<AttachmentViewerTarget | null> {
  try {
    const opened = await window.ade.files.openExternalPath({ path });
    if (opened.pathType !== "file" || !opened.openPath) return null;
    return { workspaceId: opened.workspace.id, rootPath: opened.workspace.rootPath, relativePath: opened.openPath };
  } catch {
    return null;
  }
}

/**
 * Keeps the preview open when the annotator can't load (its lazy chunk failed
 * to download) or throws while rendering: an inline error with a way back to
 * the preview, instead of the error taking the dialog and the transcript down.
 * The boundary unmounts with the annotator, so the next Annotate tries again.
 */
class AnnotatorErrorBoundary extends Component<{ onBack: () => void; children: ReactNode }, { message: string | null }> {
  state: { message: string | null } = { message: null };

  static getDerivedStateFromError(error: unknown): { message: string } {
    return { message: plainErrorText(error, "The markup tools couldn't load.") };
  }

  render(): ReactNode {
    if (this.state.message == null) return this.props.children;
    return (
      <Centered>
        <Banner
          layout="inline"
          testId="chat-attachment-annotator-error"
          model={{
            id: "annotator-load-error",
            tone: "error",
            title: "The markup tools couldn't open",
            detail: this.state.message,
            actions: [{ label: "Back to preview", onClick: this.props.onBack }],
          }}
        />
      </Centered>
    );
  }
}

function PreviewImage({ src, alt, testId }: { src: string; alt: string; testId?: string }) {
  return (
    <div className="flex h-full items-center justify-center p-4">
      <img
        src={src}
        alt={alt}
        className="max-h-full max-w-full rounded object-contain"
        data-testid={testId}
      />
    </div>
  );
}

function Centered({ children, tone }: { children: ReactNode; tone?: "danger" }) {
  return (
    <div
      className={`flex h-full items-center justify-center p-6 text-center text-sm ${
        tone === "danger" ? "text-red-300/80" : "text-fg/55"
      }`}
    >
      {children}
    </div>
  );
}
