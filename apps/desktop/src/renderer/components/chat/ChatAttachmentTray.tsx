import { Suspense, forwardRef, useEffect, useRef, useState, type MouseEvent, type ReactElement } from "react";
import { ArrowClockwise, Check, CircleNotch, Clipboard, Copy, DownloadSimple, GithubLogo, Globe, Image, PencilSimple, WarningCircle, X } from "@phosphor-icons/react";
import type { AgentChatContextAttachment, AgentChatFileRef, ChatSurfaceMode } from "../../../shared/types";
import type { OpenProjectBinding } from "../../../shared/types/core";
import { chatContextAttachmentKey } from "../../../shared/chatContextAttachments";
import { isFinalImageReadError, peekAttachmentImageDataUrl, readAttachmentImageDataUrl } from "../../lib/attachmentImage";
import { useImagePreviewRetry } from "./useImagePreviewRetry";
import { attachmentMachine } from "./draftAttachmentSources";
import { cloudLaunchAttachmentOwner } from "./launch/cloudLaunchAttachmentSources";
import { useChatImageReader } from "./agentChatApi";
import { attachmentMedia } from "../../../shared/attachmentMedia";
import { copyPictureToClipboard } from "../ui/MediaLightbox";
import { formatAttachmentSize } from "../../../shared/chatAttachmentLimits";
import { githubIssueIdentifier } from "../../../shared/laneGitHubIssue";
import { cn } from "../ui/cn";
import { getFileIcon } from "../files/filePresentation";
import { GITHUB_BRAND } from "../lanes/githubBrand";
import { JiraMark } from "../lanes/jiraBrand";
import { LinearMark, LINEAR_BRAND } from "../lanes/linearBrand";
import { fgTint } from "../lanes/laneDesignTokens";
import { ChatInlineAudio } from "./ChatInlineMedia";
import { isInlineAudioAttachment } from "./chatInlineMediaUtils";
import { useChatRuntimeScope } from "./ChatRuntimeScope";
import { resolveChatTransferTarget, useChatWorkspacePaths } from "./chatWorkspacePaths";
import { hydrateHeldAttachment, isHeldAttachmentPath } from "./heldChatAttachments";
import { base64ToBytes } from "../../lib/base64";
import {
  canCopyFile,
  downloadRawBytes,
  runFileCopy,
  runWorkspaceDownload,
  showDownloadErrorToast,
  showDownloadSavedToast,
} from "../files/v2/fileTransfer";
import {
  annotationCallbacksFor,
  type ChatAttachmentAnnotateCallbacks,
  type ChatAttachmentAnnotationHandlers,
} from "./chatAttachmentAnnotationTypes";
import {
  ATTACHMENT_TILE_ACTION_CLASS,
  ATTACHMENT_TILE_CLASS,
  ChatAttachmentPreviewModal,
  LINKED_HOVER_CLASS,
  attachmentName,
  handleImageAttachmentKeyDown,
  linkedHoverHandlers,
  useAttachmentPreview,
  type LinkedHoverProps,
} from "./chatAttachmentTileParts";
import { MediaAttachmentTile } from "./MediaAttachmentTile";

export { CHAT_IMAGE_ATTACHMENT_FOCUS_SELECTOR, useAttachmentPreview } from "./chatAttachmentTileParts";

/**
 * The same preview popup, for a caller that picks the attachment at click time
 * — the composer's inline `[Image #k]` chips are DOM nodes, not components, so
 * they cannot each own a `useAttachmentPreview`.
 */
export function ChatAttachmentPreviewDialog({
  target,
  pin,
  annotation = null,
  onClose,
}: {
  target: { path: string; title: string; fallbackImageDataUrl?: string | null } | null;
  pin: OpenProjectBinding | null;
  /** Offer Annotate for this image (a staged image the user may still change). */
  annotation?: ChatAttachmentAnnotateCallbacks | null;
  onClose: () => void;
}) {
  if (!target) return null;
  return (
    <Suspense fallback={null}>
      <ChatAttachmentPreviewModal
        attachmentPath={target.path}
        title={target.title}
        pin={pin}
        fallbackImageDataUrl={target.fallbackImageDataUrl}
        annotation={annotation}
        onClose={onClose}
      />
    </Suspense>
  );
}

/**
 * Keep the head and the extension, elide the middle. A file chip's two useful
 * ends are what the user named it and what type it is; truncating from the
 * right throws the second one away, which is exactly the part that tells them
 * whether they attached the PDF or the spreadsheet.
 */
function middleTruncateFilename(name: string, maxLength = 32): string {
  if (name.length <= maxLength) return name;
  const head = Math.ceil((maxLength - 1) / 2);
  const tail = Math.floor((maxLength - 1) / 2);
  return `${name.slice(0, head)}…${name.slice(name.length - tail)}`;
}

export type ChatAttachmentPendingImage = {
  id: string;
  name: string;
  previewUrl?: string | null;
  /**
   * Why the save failed, as a person reads it. Set: the tile (and its inline
   * token in the prompt) shows the failure with Retry and Remove instead of
   * "Saving".
   */
  error?: string | null;
  /** The failure was the link to the chat's machine: Retry, but nothing for ADE to hear about. */
  connectionTrouble?: boolean;
};

function ContextAttachmentChip({
  attachment,
  onRemove,
  onOpen,
}: {
  attachment: AgentChatContextAttachment;
  onRemove?: (key: string) => void;
  onOpen?: (attachment: AgentChatContextAttachment) => void;
}) {
  switch (attachment.type) {
    case "linear_issue":
      return <LinearIssueContextChip attachment={attachment} onRemove={onRemove} onOpen={onOpen} />;
    case "github_issue":
      return <GitHubIssueContextChip attachment={attachment} onRemove={onRemove} onOpen={onOpen} />;
    case "jira_issue":
      return <JiraIssueContextChip attachment={attachment} onRemove={onRemove} onOpen={onOpen} />;
  }
}

function LinearIssueContextChip({
  attachment,
  onRemove,
  onOpen,
}: {
  attachment: AgentChatContextAttachment;
  onRemove?: (key: string) => void;
  onOpen?: (attachment: AgentChatContextAttachment) => void;
}) {
  if (attachment.type !== "linear_issue") return null;
  const issue = attachment.issue;
  const projectLabel = issue.projectName?.trim() || issue.projectSlug || issue.teamKey || null;
  const title = [
    attachment.issue.identifier,
    attachment.issue.title,
    projectLabel,
    attachment.issue.stateName,
  ].filter(Boolean).join(" - ");

  return (
    <span
      className={cn(
        "ade-liquid-glass-pill group inline-flex max-w-full items-center gap-2 rounded-[var(--chat-radius-pill)] border px-2.5 py-1.5 text-[10px] transition-colors",
        onOpen ? "cursor-pointer" : "",
      )}
      style={{
        borderColor: LINEAR_BRAND.borderSubtle,
        background: LINEAR_BRAND.surface,
        color: LINEAR_BRAND.text,
      }}
      title={title}
      data-testid="linear-issue-context-chip"
      onClick={onOpen ? () => onOpen(attachment) : undefined}
    >
      <span
        className="flex h-4 w-4 shrink-0 items-center justify-center rounded"
        style={{ background: LINEAR_BRAND.surfaceHover, color: LINEAR_BRAND.primaryBright }}
      >
        <LinearMark size={9} />
      </span>
      <span
        className="shrink-0 rounded font-mono text-[10px] font-semibold"
        style={{ background: fgTint(8), color: LINEAR_BRAND.text, padding: "1px 4px" }}
      >
        {attachment.issue.identifier}
      </span>
      <span className="min-w-0 max-w-[240px] truncate font-sans text-[11px] font-medium text-fg/90">
        {attachment.issue.title}
      </span>
      {projectLabel ? (
        <span
          className="hidden shrink-0 rounded font-mono text-[9px] sm:inline"
          style={{ background: fgTint(5), color: LINEAR_BRAND.textMuted, padding: "1px 4px" }}
        >
          {projectLabel}
        </span>
      ) : null}
      {onRemove ? (
        <button
          type="button"
          className="rounded-full text-current/55 transition-colors hover:bg-fg/[0.06] hover:text-current"
          title={`Remove ${attachment.issue.identifier}`}
          aria-label={`Remove ${attachment.issue.identifier}`}
          onClick={(event) => {
            event.stopPropagation();
            onRemove(chatContextAttachmentKey(attachment));
          }}
        >
          <X size={10} weight="bold" />
        </button>
      ) : null}
    </span>
  );
}

function GitHubIssueContextChip({
  attachment,
  onRemove,
  onOpen,
}: {
  attachment: AgentChatContextAttachment;
  onRemove?: (key: string) => void;
  onOpen?: (attachment: AgentChatContextAttachment) => void;
}) {
  if (attachment.type !== "github_issue") return null;
  const issue = attachment.issue;
  const identifier = githubIssueIdentifier(issue);
  const title = [identifier, issue.title, issue.state].filter(Boolean).join(" - ");
  return (
    <span
      className={cn(
        "ade-liquid-glass-pill group inline-flex max-w-full items-center gap-2 rounded-[var(--chat-radius-pill)] border px-2.5 py-1.5 text-[10px] transition-colors",
        onOpen ? "cursor-pointer" : "",
      )}
      style={{
        borderColor: GITHUB_BRAND.borderSubtle,
        background: GITHUB_BRAND.surface,
        color: GITHUB_BRAND.text,
      }}
      title={title}
      data-testid="github-issue-context-chip"
      onClick={onOpen ? () => onOpen(attachment) : undefined}
    >
      <span
        className="flex h-4 w-4 shrink-0 items-center justify-center rounded"
        style={{ background: GITHUB_BRAND.surfaceHover, color: GITHUB_BRAND.primaryBright }}
      >
        <GithubLogo size={11} weight="fill" />
      </span>
      <span
        className="shrink-0 rounded font-mono text-[10px] font-semibold"
        style={{ background: fgTint(8), color: GITHUB_BRAND.text, padding: "1px 4px" }}
      >
        {identifier}
      </span>
      <span className="min-w-0 max-w-[240px] truncate font-sans text-[11px] font-medium text-fg/90">
        {issue.title}
      </span>
      {onRemove ? (
        <button
          type="button"
          className="rounded-full text-current/55 transition-colors hover:bg-fg/[0.06] hover:text-current"
          title={`Remove ${identifier}`}
          aria-label={`Remove ${identifier}`}
          onClick={(event) => {
            event.stopPropagation();
            onRemove(chatContextAttachmentKey(attachment));
          }}
        >
          <X size={10} weight="bold" />
        </button>
      ) : null}
    </span>
  );
}

function JiraIssueContextChip({
  attachment,
  onRemove,
  onOpen,
}: {
  attachment: AgentChatContextAttachment;
  onRemove?: (key: string) => void;
  onOpen?: (attachment: AgentChatContextAttachment) => void;
}) {
  if (attachment.type !== "jira_issue") return null;
  const issue = attachment.issue;
  const title = [issue.key, issue.title, issue.statusName].filter(Boolean).join(" - ");
  return (
    <span
      className={cn(
        "ade-liquid-glass-pill group inline-flex max-w-full items-center gap-2 rounded-[var(--chat-radius-pill)] border px-2.5 py-1.5 text-[10px] transition-colors",
        onOpen ? "cursor-pointer" : "",
      )}
      title={title}
      data-testid="jira-issue-context-chip"
      onClick={onOpen ? () => onOpen(attachment) : undefined}
    >
      <span className="flex h-4 w-4 shrink-0 items-center justify-center rounded bg-white/[0.08]">
        <JiraMark size={11} />
      </span>
      <span className="shrink-0 rounded bg-white/[0.08] px-1 font-mono text-[10px] font-semibold text-fg/85">
        {issue.key}
      </span>
      <span className="min-w-0 max-w-[240px] truncate font-sans text-[11px] font-medium text-fg/90">
        {issue.title}
      </span>
      {onRemove ? (
        <button
          type="button"
          className="rounded-full text-current/55 transition-colors hover:bg-white/[0.06] hover:text-current"
          title={`Remove ${issue.key}`}
          aria-label={`Remove ${issue.key}`}
          onClick={(event) => {
            event.stopPropagation();
            onRemove(chatContextAttachmentKey(attachment));
          }}
        >
          <X size={10} weight="bold" />
        </button>
      ) : null}
    </span>
  );
}

function ImageAttachmentPreview({
  attachment,
  toneClassName,
  initialPreviewUrl,
  machinePin,
  accepted = false,
  annotation = null,
  onRemove,
  onFocusPrompt,
  highlighted,
  onHoverChange,
}: {
  attachment: AgentChatFileRef;
  toneClassName: string;
  initialPreviewUrl?: string | null;
  machinePin: OpenProjectBinding | null;
  accepted?: boolean;
  /** Set for a staged image the user may still mark up. */
  annotation?: ChatAttachmentAnnotateCallbacks | null;
  onRemove?: (path: string) => void;
  onFocusPrompt?: () => void;
} & LinkedHoverProps) {
  // A personal chat's attachments live in its own store, which only its own
  // API can read; a project runtime would refuse the path.
  const personalReader = useChatImageReader();
  const personalReaderRef = useRef(personalReader);
  personalReaderRef.current = personalReader;
  const [dataUrl, setDataUrl] = useState<string | null>(() => (
    initialPreviewUrl
    ?? peekAttachmentImageDataUrl(attachment.path, machinePin, { reader: personalReader })
  ));
  // `unreachable`: the read may work later. `final`: the file itself can't be shown.
  const [previewFailure, setPreviewFailure] = useState<"unreachable" | "final" | null>(null);
  const previewFailed = previewFailure !== null;
  const previewAttempt = useImagePreviewRetry(previewFailure === "unreachable");
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const name = attachmentName(attachment.path);
  const preview = useAttachmentPreview({
    path: attachment.path,
    title: name,
    pin: machinePin,
    fallbackImageDataUrl: dataUrl,
    annotation,
  });

  // The read is keyed on the pin's identity, not the object, so a re-created
  // pin for the same machine does not read the image again.
  const machinePinRef = useRef(machinePin);
  machinePinRef.current = machinePin;
  useEffect(() => {
    let cancelled = false;
    const reader = personalReaderRef.current;
    const cached = initialPreviewUrl
      ?? peekAttachmentImageDataUrl(attachment.path, machinePinRef.current, { reader });
    setDataUrl(cached);
    setPreviewFailure(null);
    if (cached) {
      return () => {
        cancelled = true;
      };
    }
    readAttachmentImageDataUrl(attachment.path, machinePinRef.current, { reader })
      .then((result) => {
        if (!cancelled) setDataUrl(result.dataUrl);
      })
      .catch((error: unknown) => {
        if (!cancelled) setPreviewFailure(isFinalImageReadError(attachment.path, error) ? "final" : "unreachable");
      });
    return () => {
      cancelled = true;
    };
  }, [attachment.path, initialPreviewUrl, machinePin?.key, previewAttempt]);

  useEffect(() => {
    if (copyState === "idle") return;
    const timeout = window.setTimeout(() => setCopyState("idle"), 1200);
    return () => window.clearTimeout(timeout);
  }, [copyState]);

  const copyImage = async (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    try {
      // Copy the bytes already shown: the file may be on another machine or
      // in a personal chat's store, where this computer's reader cannot go.
      if (dataUrl) await copyPictureToClipboard(dataUrl);
      else await window.ade.app.writeClipboardImage(attachment.path);
      setCopyState("copied");
    } catch {
      setCopyState("failed");
    }
  };

  let copyTitle: string;
  switch (copyState) {
    case "copied":
      copyTitle = "Copied";
      break;
    case "failed":
      copyTitle = "Copy failed";
      break;
    default:
      copyTitle = `Copy ${name}`;
      break;
  }

  return (
    <>
      <div
        className={cn(
          ATTACHMENT_TILE_CLASS,
          toneClassName,
          highlighted ? LINKED_HOVER_CLASS : null,
        )}
        data-chat-attachment-path={attachment.path}
        {...linkedHoverHandlers(onHoverChange)}
      >
        <button
          type="button"
          className="block h-full w-full p-0 focus:outline-none focus:ring-1 focus:ring-white/30"
          title={`Open ${name}`}
          aria-label={`Open ${name}`}
          data-chat-image-attachment-focus-target="true"
          onKeyDown={(event) => handleImageAttachmentKeyDown(event, {
            onRemove: onRemove ? () => onRemove(attachment.path) : undefined,
            onFocusPrompt,
          })}
          onClick={preview.open}
        >
          {dataUrl ? (
            <img
              src={dataUrl}
              alt={name}
              className="h-full w-full object-cover"
              draggable={false}
              // A host without a TIFF/HEIC decoder sends the original bytes,
              // which this renderer cannot draw: fall back to the placeholder.
              onError={() => {
                setDataUrl(null);
                setPreviewFailure("final");
              }}
            />
          ) : (
            <span className="flex h-full w-full items-center justify-center bg-black/18 text-current/60">
              <Image size={18} weight="bold" />
            </span>
          )}
        </button>
        {previewFailed ? (
          <span className="absolute inset-x-1 bottom-1 truncate rounded bg-black/65 px-1 py-0.5 text-center text-[8px] text-white/75">
            No preview
          </span>
        ) : null}
        {/* Top left: clear of the "No preview" label below and the hover actions on the right. */}
        {accepted ? (
          <span
            className="pointer-events-none absolute left-0.5 top-0.5 inline-flex h-3.5 w-3.5 items-center justify-center rounded-full bg-emerald-500 text-white shadow-sm"
            title="Sent to the agent"
            aria-label="Sent to the agent"
            data-testid="chat-image-attachment-accepted"
          >
            <Check size={8} weight="bold" />
          </span>
        ) : null}
        <span className="pointer-events-none absolute inset-0 flex items-start justify-end gap-1 bg-black/0 p-1 opacity-0 transition-opacity group-hover/image:bg-black/35 group-hover/image:opacity-100 group-focus-within/image:bg-black/35 group-focus-within/image:opacity-100">
          <button
            type="button"
            className={ATTACHMENT_TILE_ACTION_CLASS}
            title={copyTitle}
            aria-label={`Copy ${name}`}
            onClick={copyImage}
          >
            <Copy size={11} weight="bold" />
          </button>
          {annotation && !previewFailed ? (
            <button
              type="button"
              className="pointer-events-auto absolute bottom-1 left-1 inline-flex h-5 w-5 items-center justify-center rounded border border-fg/10 bg-black/70 text-white/80 transition-colors hover:bg-black hover:text-white"
              title={`Annotate ${name}`}
              aria-label={`Annotate ${name}`}
              onClick={(event) => {
                event.stopPropagation();
                preview.openAnnotate();
              }}
            >
              <PencilSimple size={11} weight="bold" />
            </button>
          ) : null}
          {onRemove ? (
            <button
              type="button"
              className={ATTACHMENT_TILE_ACTION_CLASS}
              title={`Remove ${name}`}
              aria-label={`Remove ${name}`}
              onClick={(event) => {
                event.stopPropagation();
                onRemove(attachment.path);
              }}
            >
              <X size={11} weight="bold" />
            </button>
          ) : null}
        </span>
      </div>
      {preview.element}
    </>
  );
}

function PendingImageAttachmentPreview({
  attachment,
  toneClassName,
  onRemove,
  onRetry,
  onFocusPrompt,
}: {
  attachment: ChatAttachmentPendingImage;
  toneClassName: string;
  onRemove?: (id: string) => void;
  onRetry?: (id: string) => void;
  onFocusPrompt?: () => void;
}) {
  const failed = Boolean(attachment.error);
  return (
    <div
      className={cn(
        "group/image relative h-14 w-14 shrink-0 overflow-hidden rounded-md border p-0 text-left transition-colors focus:outline-none focus:ring-1 focus:ring-white/25",
        toneClassName,
        failed && "border-amber-400/45",
      )}
      title={failed ? attachment.error ?? undefined : `Attaching ${attachment.name}`}
      aria-label={failed ? `${attachment.name} didn't attach` : `Attaching ${attachment.name}`}
      data-chat-pending-attachment-id={attachment.id}
      data-chat-pending-attachment-failed={failed ? "true" : undefined}
      role="status"
      tabIndex={0}
      data-chat-image-attachment-focus-target="true"
      onKeyDown={(event) => handleImageAttachmentKeyDown(event, {
        onRemove: onRemove ? () => onRemove(attachment.id) : undefined,
        onFocusPrompt,
      })}
    >
      {attachment.previewUrl ? (
        <img
          src={attachment.previewUrl}
          alt={`${attachment.name} preview`}
          className={cn("h-full w-full object-cover", failed ? "opacity-45" : "opacity-80")}
          draggable={false}
        />
      ) : (
        <span className="flex h-full w-full items-center justify-center bg-black/18 text-current/60">
          <Image size={18} weight="bold" />
        </span>
      )}
      {failed ? (
        onRetry ? (
          <button
            type="button"
            className="absolute inset-x-1 bottom-1 inline-flex items-center justify-center gap-0.5 rounded bg-black/75 px-1 py-0.5 text-[8px] font-medium text-amber-100 transition-colors hover:bg-black"
            title={`Try attaching ${attachment.name} again`}
            aria-label={`Try attaching ${attachment.name} again`}
            onClick={() => onRetry(attachment.id)}
          >
            <ArrowClockwise size={8} weight="bold" />
            Retry
          </button>
        ) : null
      ) : (
        <span className="pointer-events-none absolute inset-x-1 bottom-1 truncate rounded bg-black/65 px-1 py-0.5 text-center text-[8px] text-white/75">
          Saving
        </span>
      )}
      {failed ? (
        <span className="pointer-events-none absolute left-1 top-1 inline-flex text-amber-300 drop-shadow" aria-hidden>
          <WarningCircle size={13} weight="fill" />
        </span>
      ) : null}
      {onRemove ? (
        <button
          type="button"
          className="absolute right-1 top-1 inline-flex h-5 w-5 items-center justify-center rounded border border-fg/10 bg-black/70 text-white/80 transition-colors hover:bg-black hover:text-white"
          title={failed ? `Remove ${attachment.name}` : `Cancel ${attachment.name}`}
          aria-label={failed ? `Remove ${attachment.name}` : `Cancel ${attachment.name}`}
          onClick={() => onRemove(attachment.id)}
        >
          <X size={11} weight="bold" />
        </button>
      ) : null}
    </div>
  );
}

/**
 * Every non-image attachment, as one chip: type icon, middle-truncated name,
 * human size when known, remove ×.
 *
 * Size is shown only when the caller knows it. The composer does — it staged
 * the file and has the `File.size` — but a chip re-rendered from transcript
 * history has only a path, and statting every attachment of every past message
 * would be a per-chip round trip (two, on a remote machine) to render one
 * label. The chip degrades to name-only rather than paying that, or worse,
 * flashing a number in late.
 */
function FileAttachmentChip({
  attachment,
  transferring,
  toneClassName,
  sizeBytes,
  machinePin,
  onRemove,
  onFocusPrompt,
  highlighted,
  onHoverChange,
}: {
  attachment: AgentChatFileRef;
  transferring: boolean;
  toneClassName: string;
  sizeBytes?: number;
  machinePin: OpenProjectBinding | null;
  onRemove?: (path: string) => void;
  onFocusPrompt?: () => void;
} & LinkedHoverProps) {
  const name = attachmentName(attachment.path);
  const preview = useAttachmentPreview({ path: attachment.path, title: name, pin: machinePin });
  const onOpen = preview.open;
  const chatScope = useChatRuntimeScope();
  const chatWorkspacePaths = useChatWorkspacePaths();
  const laneId = chatScope.laneId;
  const [downloading, setDownloading] = useState(false);
  const readHeldFile = async () => {
    const entry = await hydrateHeldAttachment(attachment.path);
    if (!entry) {
      throw new Error("The staged file bytes are no longer available on this device.");
    }
    return entry;
  };
  const resolveTransferTarget = () => resolveChatTransferTarget({
    target: attachment.path,
    resolveWorkspacePath: chatWorkspacePaths?.resolveWorkspacePath,
    laneId,
    pin: machinePin,
    fallbackPin: chatScope.binding,
    allowLocalExternalFallback: (machinePin ?? chatScope.binding)?.kind === "local",
  });
  const handleQuickDownload = async () => {
    if (downloading) return;
    setDownloading(true);
    try {
      if (isHeldAttachmentPath(attachment.path)) {
        const entry = await readHeldFile();
        const result = await downloadRawBytes({
          bytes: base64ToBytes(entry.data),
          fileName: entry.filename || name,
          mimeType: entry.mimeType ?? undefined,
        });
        if (!result.canceled) showDownloadSavedToast(result);
        return;
      }
      const target = await resolveTransferTarget();
      if (!target) return;
      await runWorkspaceDownload({
        files: target.files,
        workspaceId: target.resolved.workspaceId,
        path: target.resolved.path,
        isDirectory: target.resolved.pathType === "directory",
        fileName: name,
      });
    } catch (err) {
      showDownloadErrorToast(name, err);
    } finally {
      setDownloading(false);
    }
  };
  const handleCopyFile = () => {
    void runFileCopy(async () => {
      if (isHeldAttachmentPath(attachment.path)) {
        const entry = await readHeldFile();
        return { bytes: base64ToBytes(entry.data), fileName: entry.filename || name };
      }
      const target = await resolveTransferTarget();
      if (!target) return null;
      return {
        files: target.files,
        workspaceId: target.resolved.workspaceId,
        path: target.resolved.path,
        isDirectory: target.resolved.pathType === "directory",
        fileName: name,
      };
    });
  };
  const mimeType = attachment.type === "image-url" ? undefined : attachment.mimeType;
  if (!onRemove && isInlineAudioAttachment(attachment.path, mimeType)) {
    return (
      <>
        <ChatInlineAudio
          name={name}
          attachmentPath={attachment.path}
          mimeType={mimeType}
          pin={machinePin}
          laneId={laneId}
          onOpen={onOpen}
        />
        {preview.element}
      </>
    );
  }
  const { icon: Icon, color } = getFileIcon(name);
  const icon = <Icon size={13} weight="bold" style={{ color }} className="shrink-0" />;
  const sizeLabel = typeof sizeBytes === "number" && Number.isFinite(sizeBytes)
    ? formatAttachmentSize(sizeBytes)
    : null;
  return (
    <>
    <span
      className={cn(
        "ade-liquid-glass-pill group inline-flex max-w-full cursor-pointer items-center gap-2 rounded-[var(--chat-radius-pill)] border px-2.5 py-1.5 transition-[color,background-color,box-shadow] focus:outline-none focus:ring-1 focus:ring-white/25",
        toneClassName,
        highlighted ? LINKED_HOVER_CLASS : null,
      )}
      data-chat-attachment-path={attachment.path}
      {...linkedHoverHandlers(onHoverChange)}
      title={sizeLabel ? `${name} — ${sizeLabel}` : name}
      role="button"
      aria-label={`Open ${name}`}
      tabIndex={0}
      data-testid="chat-file-attachment-chip"
      data-chat-image-attachment-focus-target="true"
      onClick={onOpen}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          event.stopPropagation();
          onOpen();
          return;
        }
        handleImageAttachmentKeyDown(event, {
          onRemove: onRemove ? () => onRemove(attachment.path) : undefined,
          onFocusPrompt,
        });
      }}
    >
      {transferring ? <TransferStatus name={name} className="size-[13px]">{icon}</TransferStatus> : icon}
      <span className="min-w-0 max-w-[240px] truncate text-[11px] font-medium text-fg/85">
        {middleTruncateFilename(name)}
      </span>
      {sizeLabel ? (
        <span className="shrink-0 text-[10px] tabular-nums text-current/45">{sizeLabel}</span>
      ) : null}
      {onRemove ? (
        <button
          type="button"
          className="shrink-0 rounded-full text-current/45 transition-colors hover:bg-fg/[0.06] hover:text-current"
          title={`Remove ${name}`}
          aria-label={`Remove ${name}`}
          onClick={(event) => {
            event.stopPropagation();
            onRemove(attachment.path);
          }}
        >
          <X size={10} weight="bold" />
        </button>
      ) : (
        <span className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            disabled={downloading}
            className={cn(
              "shrink-0 rounded-full p-0.5 text-current/55 transition-opacity hover:bg-fg/[0.08] hover:text-current disabled:opacity-45",
              downloading ? "opacity-100" : "opacity-0 focus-visible:opacity-100 group-hover:opacity-100",
            )}
            title={`Download ${name}`}
            aria-label={`Download ${name}`}
            onClick={(event) => {
              event.stopPropagation();
              void handleQuickDownload();
            }}
          >
            {downloading ? <CircleNotch size={11} className="animate-spin" /> : <DownloadSimple size={11} weight="bold" />}
          </button>
          {canCopyFile() ? (
            <button
              type="button"
              className="shrink-0 rounded-full p-0.5 text-current/55 opacity-0 transition-opacity hover:bg-fg/[0.08] hover:text-current focus-visible:opacity-100 group-hover:opacity-100"
              title={`Copy file ${name}`}
              aria-label={`Copy file ${name}`}
              onClick={(event) => {
                event.stopPropagation();
                handleCopyFile();
              }}
            >
              <Clipboard size={11} weight="bold" />
            </button>
          ) : null}
        </span>
      )}
    </span>
    {preview.element}
    </>
  );
}

function ImageUrlAttachmentChip({
  path,
  url,
  label,
  toneClassName,
  onRemove,
  onFocusPrompt,
  highlighted,
  onHoverChange,
}: {
  path: string;
  url: string;
  label: string;
  toneClassName: string;
  onRemove?: (path: string) => void;
  onFocusPrompt?: () => void;
} & LinkedHoverProps) {
  const [imageFailed, setImageFailed] = useState(false);
  return (
    <span
      className={cn(
        "ade-liquid-glass-pill group inline-flex max-w-full items-center gap-2 rounded-[var(--chat-radius-pill)] px-2 py-1 transition-[color,background-color,box-shadow] focus:outline-none focus:ring-1 focus:ring-white/25",
        toneClassName,
        highlighted ? LINKED_HOVER_CLASS : null,
      )}
      data-chat-attachment-path={path}
      {...linkedHoverHandlers(onHoverChange)}
      title={url}
      tabIndex={0}
      data-chat-image-attachment-focus-target="true"
      onKeyDown={(event) => handleImageAttachmentKeyDown(event, {
        onRemove: onRemove ? () => onRemove(path) : undefined,
        onFocusPrompt,
      })}
    >
      {imageFailed ? (
        <Globe size={12} weight="bold" />
      ) : (
        <img
          src={url}
          alt={label}
          loading="lazy"
          draggable={false}
          onError={() => setImageFailed(true)}
          className="h-8 w-8 shrink-0 rounded-sm border border-fg/10 bg-black/30 object-cover"
        />
      )}
      <span className="flex min-w-0 flex-col leading-tight">
        <span className="max-w-[220px] truncate text-[11px] font-medium">{label}</span>
      </span>
      {onRemove ? (
        <button
          type="button"
          className="rounded-full text-current/45 transition-colors hover:bg-fg/[0.06] hover:text-current"
          title={`Remove ${label}`}
          aria-label={`Remove ${label}`}
          onClick={() => onRemove(path)}
        >
          <X size={10} weight="bold" />
        </button>
      ) : null}
    </span>
  );
}

function TransferStatus({ name, className, children }: { name: string; className: string; children?: ReactElement }) {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setVisible(true), 500);
    return () => window.clearTimeout(timer);
  }, []);
  if (!visible) return children ?? null;
  return (
    <span
      role="status"
      className={cn("pointer-events-none inline-flex shrink-0 items-center justify-center", className)}
    >
      <CircleNotch size={12} weight="bold" className="motion-safe:animate-spin" aria-hidden />
      <span className="sr-only">Copying {name} to the selected machine</span>
    </span>
  );
}

type ChatAttachmentTrayProps = {
  attachments: AgentChatFileRef[];
  transferPaths?: ReadonlySet<string> | null;
  /** Keep the remove control, but do not read a path without a known owner. */
  unverifiedPaths?: ReadonlySet<string> | null;
  previewOwner?: (path: string) => OpenProjectBinding | null;
  contextAttachments?: AgentChatContextAttachment[];
  pendingImageAttachments?: ChatAttachmentPendingImage[];
  imagePreviewUrls?: Record<string, string | undefined>;
  /**
   * Staged sizes by path. The composer knows them from the `File` it staged;
   * a tray rendered from transcript history does not, and chips render
   * name-only there rather than statting every past attachment.
   */
  attachmentSizes?: Record<string, number | undefined>;
  /**
   * Machine that owns these attachments. The preview popup reads the file
   * through the Files API with this pin, so an attachment staged on a paired
   * host opens from that host instead of resolving a same-named path here.
   */
  machinePin?: OpenProjectBinding | null;
  mode: ChatSurfaceMode;
  /** The message carrying these attachments reached the agent: image previews get a check. */
  accepted?: boolean;
  /** Synthetic launch message id (`launch-prompt:*` / `launch-queued:*`), null for real transcript messages. */
  launchMessageId?: string | null;
  onRemove?: (path: string) => void;
  onRemoveContext?: (key: string) => void;
  onOpenContext?: (attachment: AgentChatContextAttachment) => void;
  onRemovePendingImageAttachment?: (id: string) => void;
  /** Tries a pending image whose save failed again. */
  onRetryPendingImageAttachment?: (id: string) => void;
  onFocusPrompt?: () => void;
  /** Path whose inline composer chip is hovered; that tray item lights up. */
  highlightedPath?: string | null;
  /** Hovering a tray item reports its path (null on leave), for the reverse glow. */
  onHoverAttachment?: (path: string | null) => void;
  /**
   * Stable draft IDs, index-aligned with `attachments`. Used as the tray item
   * key, so re-staging a marked-up image under a new path keeps its tile (and
   * its open preview popup) mounted instead of remounting it mid-save.
   */
  attachmentDraftIds?: readonly string[];
  /** Save, revert and can-revert for marked-up images. Set: image previews offer Annotate. */
  annotationHandlers?: ChatAttachmentAnnotationHandlers | null;
  className?: string;
};

export const ChatAttachmentTray = forwardRef<HTMLDivElement, ChatAttachmentTrayProps>(function ChatAttachmentTray({
  attachments,
  transferPaths,
  unverifiedPaths,
  previewOwner = attachmentMachine,
  contextAttachments = [],
  pendingImageAttachments = [],
  imagePreviewUrls = {},
  attachmentSizes = {},
  machinePin = null,
  mode,
  accepted = false,
  launchMessageId = null,
  onRemove,
  onRemoveContext,
  onOpenContext,
  onRemovePendingImageAttachment,
  onRetryPendingImageAttachment,
  onFocusPrompt,
  highlightedPath = null,
  onHoverAttachment,
  attachmentDraftIds,
  annotationHandlers = null,
  className,
}, ref) {
  const { sessionId } = useChatRuntimeScope();
  if (!attachments.length && !contextAttachments.length && !pendingImageAttachments.length) return null;

  let chipTone: string;
  switch (mode) {
    case "resolver":
      chipTone = "border-orange-400/18 bg-orange-500/10 text-orange-100";
      break;
    default:
      chipTone = "border-[color:color-mix(in_srgb,var(--chat-accent)_22%,transparent)] bg-[color:color-mix(in_srgb,var(--chat-accent)_10%,transparent)] text-fg/82";
      break;
  }

  // An id array out of step with `attachments` (mid re-stage) would key a tile
  // or aim an edit at the wrong attachment; fall back to paths until it lines up.
  const draftIdsAligned = attachmentDraftIds?.length === attachments.length;

  return (
    <div
      ref={ref}
      className={cn("flex flex-wrap items-center gap-2 px-4 py-3", className)}
      data-chat-attachment-tray="true"
    >
      {contextAttachments.map((attachment) => (
        <ContextAttachmentChip
          key={chatContextAttachmentKey(attachment)}
          attachment={attachment}
          onRemove={onRemoveContext}
          onOpen={onOpenContext}
        />
      ))}
      {pendingImageAttachments.map((attachment) => (
        <PendingImageAttachmentPreview
          key={attachment.id}
          attachment={attachment}
          toneClassName={chipTone}
          onRemove={onRemovePendingImageAttachment}
          onRetry={onRetryPendingImageAttachment}
          onFocusPrompt={onFocusPrompt}
        />
      ))}
      {attachments.map((attachment, index) => {
        const draftId = draftIdsAligned ? attachmentDraftIds?.[index] ?? null : null;
        const itemKey = draftId ?? attachment.path;
        const highlighted = highlightedPath === attachment.path;
        const onHoverChange = onHoverAttachment
          ? (hovered: boolean) => onHoverAttachment(hovered ? attachment.path : null)
          : undefined;
        if (attachment.type === "image-url") {
          const label = (() => {
            try {
              const parsed = new URL(attachment.url);
              return parsed.hostname || attachment.url;
            } catch {
              return attachmentName(attachment.url);
            }
          })();
          return (
            <ImageUrlAttachmentChip
              key={itemKey}
              path={attachment.path}
              url={attachment.url}
              label={label}
              toneClassName={chipTone}
              onRemove={onRemove}
              onFocusPrompt={onFocusPrompt}
              highlighted={highlighted}
              onHoverChange={onHoverChange}
            />
          );
        }
        if (onRemove && unverifiedPaths?.has(attachment.path)) {
          const name = attachmentName(attachment.path);
          return (
            <span key={itemKey} className={cn("inline-flex max-w-full items-center gap-2 rounded-full border px-2.5 py-1.5", chipTone)}>
              <span className="max-w-[240px] truncate text-[11px]">{middleTruncateFilename(name)}</span>
              <button type="button" aria-label={`Remove ${name}`} onClick={() => onRemove(attachment.path)}>
                <X size={12} weight="bold" />
              </button>
            </span>
          );
        }
        // A draft can include a file staged on another computer until it is copied.
        // So can a synthetic stand-in message while its cloud lane is still setting up.
        const ownerPin = (onRemove ? previewOwner(attachment.path) : cloudLaunchAttachmentOwner(sessionId, attachment.path, launchMessageId)) ?? machinePin;
        const transferring = Boolean(onRemove && transferPaths?.has(attachment.path));
        // Keep the same wrapper and key throughout a move so the preview
        // stays mounted. Progress never takes up space in the tray.
        const withTileStatus = (position: string, item: ReactElement) => !onRemove ? item : (
          <div key={itemKey} className="relative inline-flex max-w-full">
            {item}
            {transferring && (
              <TransferStatus
                name={attachmentName(attachment.path)}
                className={cn("absolute size-4 rounded-full bg-black/75 text-white", position)}
              />
            )}
          </div>
        );
        if (attachment.type === "image") {
          const annotation = annotationCallbacksFor(annotationHandlers, { id: draftId, path: attachment.path });
          return withTileStatus("bottom-1 right-1",
            <ImageAttachmentPreview
              key={itemKey}
              attachment={attachment}
              toneClassName={chipTone}
              initialPreviewUrl={imagePreviewUrls[attachment.path]}
              machinePin={ownerPin}
              accepted={accepted}
              annotation={annotation}
              onRemove={onRemove}
              onFocusPrompt={onFocusPrompt}
              highlighted={highlighted}
              onHoverChange={onHoverChange}
            />
          );
        }
        // In the composer an audio, video or PDF file is a tile beside the
        // images; a sent message keeps its chip (and its inline audio player).
        const media = onRemove ? attachmentMedia(attachment, attachment.path) : null;
        if (media && onRemove) {
          // Leave the bottom label, top-right remove button and video play glyph clear.
          const position = media.kind === "video" ? "left-1 top-1/2 -translate-y-1/2" : "left-1 top-1";
          return withTileStatus(position,
            <MediaAttachmentTile
              key={itemKey}
              attachment={attachment}
              media={media}
              knownSizeBytes={attachmentSizes[attachment.path]}
              toneClassName={chipTone}
              machinePin={ownerPin}
              onRemove={onRemove}
              onFocusPrompt={onFocusPrompt}
              highlighted={highlighted}
              onHoverChange={onHoverChange}
            />
          );
        }
        return (
          <FileAttachmentChip
            key={itemKey}
            attachment={attachment}
            transferring={transferring}
            toneClassName={chipTone}
            sizeBytes={attachmentSizes[attachment.path]}
            machinePin={ownerPin}
            onRemove={onRemove}
            onFocusPrompt={onFocusPrompt}
            highlighted={highlighted}
            onHoverChange={onHoverChange}
          />
        );
      })}
    </div>
  );
});
