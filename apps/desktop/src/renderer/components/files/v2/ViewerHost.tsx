import React, { useEffect, useState } from "react";
import { Lock } from "@phosphor-icons/react";
import { COLORS } from "../../lanes/laneDesignTokens";
import { retryableLoad } from "../../../lib/retryableLoad";
import { Banner } from "../../ui/notice";
import type { MonacoModelRegistry } from "../monacoModelRegistry";
import type { EditorTab, ViewerKind } from "./editorGroupsStore";
import { useFileContent } from "./useFileContent";
import type { PinnedFilesApi } from "./pinnedFilesApi";
import type { FileContent, FileTextDecoding, OpenProjectBinding } from "../../../../shared/types";
import { tabIsTextEditable, viewerKindForContent } from "./viewerRegistry";
import { CodeViewer } from "./viewers/CodeViewer";
import { CenteredBanner, ViewerCrashBoundary } from "./viewers/ViewerCrashBoundary";
import { ImageViewer } from "./viewers/ImageViewer";
import { MarkdownViewer } from "./viewers/MarkdownViewer";
import { HtmlViewer } from "./viewers/HtmlViewer";
import { CsvViewer } from "./viewers/CsvViewer";
import { SpreadsheetViewer } from "./viewers/SpreadsheetViewer";
import { PresentationViewer } from "./viewers/PresentationViewer";
import { WordViewer } from "./viewers/WordViewer";
import { FontViewer } from "./viewers/FontViewer";
import { MermaidViewer } from "./viewers/MermaidViewer";
import { PdfViewer } from "./viewers/PdfViewer";
import { MediaViewer } from "./viewers/MediaViewer";
import { DocumentViewer } from "./viewers/DocumentViewer";
import { LargeTextViewer } from "./viewers/LargeTextViewer";
import { BinaryViewer } from "./viewers/BinaryViewer";
import type { EditorApi, EditorThemeMode, ViewerProps } from "./viewers/types";

/**
 * three.js and its loaders are large and almost no one opens a 3D file, so
 * the 3D viewer is its own chunk, fetched the first time one opens. A fetch
 * that fails goes to the viewer's boundary, whose "Try again" fetches it again.
 */
const loadModel3dViewer = retryableLoad(() => import("./viewers/Model3dViewer")).get;

function Model3dViewer(props: ViewerProps) {
  const [loaded, setLoaded] = useState<{ Viewer: React.ComponentType<ViewerProps> } | { error: unknown } | null>(null);
  useEffect(() => {
    let live = true;
    loadModel3dViewer().then(
      (module) => {
        if (live) setLoaded({ Viewer: module.Model3dViewer });
      },
      (error: unknown) => {
        if (live) setLoaded({ error });
      },
    );
    return () => {
      live = false;
    };
  }, []);
  if (!loaded) return <Centered>Loading the 3D viewer…</Centered>;
  if ("error" in loaded) throw loaded.error;
  return <loaded.Viewer {...props} />;
}

export type ViewerHostProps = {
  workspaceId: string;
  files: PinnedFilesApi;
  rootPath: string;
  /**
   * The copy path actions name (see `ViewerProps.pathPin`). Omitted: the copy
   * `files` reads, which is right whenever the file is not in a folder opened
   * from this computer's Finder.
   */
  pathPin?: OpenProjectBinding;
  tab: EditorTab;
  theme: EditorThemeMode;
  registry: MonacoModelRegistry;
  reloadToken?: number;
  onDirtyChange?: (tabId: string, dirty: boolean) => void;
  onEdit?: (tabId: string) => void;
  onRegisterEditorApi?: (tabId: string, api: EditorApi | null) => void;
  /** Whether the loaded tab can be edited and saved, once its content is in. */
  onEditableChange?: (tabId: string, editable: boolean) => void;
  onError?: (message: string) => void;
};

/**
 * Resolve the active tab's viewer from its kind and render it with the loaded
 * file content for the active workbench tab.
 */
export function ViewerHost(props: ViewerHostProps) {
  const { workspaceId, files, tab, reloadToken = 0, onEditableChange } = props;
  // "Try again" on a failed read, counted for the tab it was pressed on: any
  // other tab keeps reading from the cache.
  const [readRetry, setReadRetry] = useState({ tabId: tab.id, count: 0 });
  const readRetries = readRetry.tabId === tab.id ? readRetry.count : 0;
  const contentState = useFileContent(files, workspaceId, tab.path, reloadToken + readRetries);
  const content = contentState.status === "ready" ? contentState.content : null;
  // Unsaved edits keep the code editor (read-only if the file on disk is no
  // longer plain text), so they stay in view and no other viewer's save path
  // can write them over a file that changed underneath.
  const kind = content && !props.registry.isDirty(tab.id) ? viewerKindForContent(tab.viewerKind, content) : tab.viewerKind;
  const editable = content ? tabIsTextEditable(kind, content) : null;
  useEffect(() => {
    if (editable !== null) onEditableChange?.(tab.id, editable);
  }, [editable, onEditableChange, tab.id]);

  if (contentState.status === "loading") {
    return <Centered>Loading {tab.title}…</Centered>;
  }
  if (contentState.status === "error") {
    const retryRead = () => setReadRetry({ tabId: tab.id, count: readRetries + 1 });
    return (
      <CenteredBanner
        model={{
          id: "files-viewer-read-error",
          tone: "error",
          title: `Couldn't open ${tab.title}`,
          detail: contentState.error,
          actions: [{ label: "Try again", onClick: retryRead }],
          // Closing the message reads the file again, rather than leaving an empty pane.
          dismiss: { onDismiss: retryRead },
        }}
      />
    );
  }

  const viewerProps: ViewerProps = {
    workspaceId,
    files,
    rootPath: props.rootPath,
    pathPin: props.pathPin ?? files.pin,
    tab,
    content: contentState.content,
    // Read-only only when the payload can't round-trip as text (partial stream,
    // binary, base64, or text that is not UTF-8) — never as a trust/permission
    // gate on writable text files.
    readOnly: !editable,
    theme: props.theme,
    registry: props.registry,
    onDirtyChange: props.onDirtyChange,
    onEdit: props.onEdit,
    onRegisterEditorApi: props.onRegisterEditorApi,
    onError: props.onError,
  };

  // Neither the boundary nor the column is keyed or swapped per tab: either
  // would rebuild the shared code editor on every tab switch.
  const decoding = contentState.content.textDecoding;
  return (
    // Reset when new content lands, not when a reload starts: until then the
    // old content is still what would draw.
    <ViewerCrashBoundary resetKey={`${tab.id}:${contentState.revision}`} title={tab.title} kind={kind}>
      <div className="flex h-full min-h-0 flex-col">
        {decoding ? (
          <div className="shrink-0 px-3 pt-2">
            <Banner
              layout="inline"
              announce={false}
              model={{
                id: "files-text-decoding",
                tone: "info",
                icon: <Lock size={14} />,
                title: TEXT_DECODING_NOTICE[decoding],
              }}
            />
          </div>
        ) : null}
        <div className="min-h-0 min-w-0 flex-1">{renderViewer(kind, viewerProps, contentState.revision)}</div>
      </div>
    </ViewerCrashBoundary>
  );
}

/** Why a text file that is not UTF-8 opens read-only. */
const TEXT_DECODING_NOTICE: Record<FileTextDecoding, string> = {
  "utf-16le": "Read-only: this file is UTF-16 text, and saving here would rewrite it as UTF-8.",
  "utf-16be": "Read-only: this file is UTF-16 text, and saving here would rewrite it as UTF-8.",
  "windows-1252": "Read-only: this file is Windows-1252 text, and saving here would rewrite it as UTF-8.",
  "utf-8-lossy": "Read-only: some bytes in this file aren't valid UTF-8 (shown as �), and saving here would replace them.",
};

/**
 * Previews drawn wholly from the loaded `content`. A reload re-renders them in
 * place with their scroll and view state; every other non-code viewer reads
 * the file's bytes itself, so it remounts once a reload lands to read them.
 */
function drawsFromContent(kind: ViewerKind, content: FileContent): boolean {
  return kind === "markdown" || kind === "html" || kind === "mermaid" || (kind === "csv" && !content.isPartial);
}

function renderViewer(kind: ViewerKind, viewerProps: ViewerProps, revision: number): React.ReactNode {
  const { tab } = viewerProps;
  // Non-code viewers carry per-tab view state (zoom, page, scroll), so key them
  // by tab id to reset when the active tab identity changes. CodeViewer is
  // intentionally NOT keyed: one stable Monaco instance per group re-binds
  // models via the registry, so tab switches are an instant setModel rather than
  // an editor rebuild.
  const key = drawsFromContent(kind, viewerProps.content) ? tab.id : `${tab.id}:${revision}`;
  switch (kind) {
    case "image":
      return <ImageViewer key={key} {...viewerProps} />;
    case "markdown":
      return <MarkdownViewer key={key} {...viewerProps} />;
    case "html":
      return <HtmlViewer key={key} {...viewerProps} />;
    case "csv":
      return <CsvViewer key={key} {...viewerProps} />;
    case "spreadsheet":
      return <SpreadsheetViewer key={key} {...viewerProps} />;
    case "presentation":
      return <PresentationViewer key={key} {...viewerProps} />;
    case "word":
      return <WordViewer key={key} {...viewerProps} />;
    case "font":
      return <FontViewer key={key} {...viewerProps} />;
    case "mermaid":
      return <MermaidViewer key={key} {...viewerProps} />;
    case "pdf":
      return <PdfViewer key={key} {...viewerProps} />;
    case "audio":
      return <MediaViewer key={key} {...viewerProps} kind="audio" />;
    case "video":
      return <MediaViewer key={key} {...viewerProps} kind="video" />;
    case "document":
      return <DocumentViewer key={key} {...viewerProps} />;
    case "model3d":
      return <Model3dViewer key={key} {...viewerProps} />;
    case "largeText":
      return <LargeTextViewer key={key} {...viewerProps} />;
    case "binary":
      return <BinaryViewer key={key} {...viewerProps} />;
    case "code":
    default:
      return <CodeViewer {...viewerProps} />;
  }
}

function Centered({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex h-full items-center justify-center p-6 text-center text-sm" style={{ color: COLORS.textDim }}>
      {children}
    </div>
  );
}
