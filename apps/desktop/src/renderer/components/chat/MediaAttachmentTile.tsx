import { useRef, useState, type PointerEvent } from "react";
import { FilePdf, FilmStrip, Play, Waveform, X } from "@phosphor-icons/react";
import type { AgentChatFileRef } from "../../../shared/types";
import type { OpenProjectBinding } from "../../../shared/types/core";
import { MEDIA_KIND_LABEL, type AttachmentMedia } from "../../../shared/attachmentMedia";
import { formatAttachmentSize } from "../../../shared/chatAttachmentLimits";
import { cn } from "../ui/cn";
import { useChatPaneScope } from "./agentChatApi";
import { useChatRuntimeScope } from "./ChatRuntimeScope";
import {
  ATTACHMENT_TILE_ACTION_CLASS,
  ATTACHMENT_TILE_CLASS,
  LINKED_HOVER_CLASS,
  attachmentName,
  handleImageAttachmentKeyDown,
  linkedHoverHandlers,
  useAttachmentPreview,
  type LinkedHoverProps,
} from "./chatAttachmentTileParts";
import { useMediaTilePreview } from "./mediaAttachmentThumbnails";
import { formatMediaDuration } from "./mediaDuration";

const MEDIA_KIND_ICON = { audio: Waveform, video: FilmStrip, pdf: FilePdf } as const;

/**
 * A staged audio, video or PDF file as a tile the size of an image tile: a
 * video frame (move the pointer across it to scrub), the first PDF page, or
 * the audio's waveform, with its length or page count. When no thumbnail can
 * be made, the tile shows the kind icon, the name and the size.
 */
export function MediaAttachmentTile({
  attachment,
  media,
  knownSizeBytes,
  toneClassName,
  machinePin,
  onRemove,
  onFocusPrompt,
  highlighted,
  onHoverChange,
}: {
  attachment: AgentChatFileRef;
  media: AttachmentMedia;
  /** The size the tray already knows, for when no thumbnail can supply one. */
  knownSizeBytes?: number;
  toneClassName: string;
  machinePin: OpenProjectBinding | null;
  onRemove: (path: string) => void;
  onFocusPrompt?: () => void;
} & LinkedHoverProps) {
  const name = attachmentName(attachment.path);
  const preview = useAttachmentPreview({ path: attachment.path, title: name, pin: machinePin });
  const laneId = useChatRuntimeScope().laneId;
  const personalChat = useChatPaneScope() != null;
  const { preview: thumbnail, markFailed } = useMediaTilePreview({
    path: attachment.path,
    kind: media.kind,
    mimeType: media.type,
    pin: machinePin,
    laneId,
    disabled: personalChat,
  });
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const posterTimeRef = useRef(0);
  const [durationSec, setDurationSec] = useState<number | null>(null);
  const kind = media.kind;
  const Icon = MEDIA_KIND_ICON[kind];

  let corner: string | null = null;
  if (thumbnail.state === "pdf") corner = `${thumbnail.pages} pp`;
  else if (thumbnail.state === "audio" && thumbnail.durationSec != null) corner = formatMediaDuration(thumbnail.durationSec);
  else if (thumbnail.state === "video" && durationSec != null) corner = formatMediaDuration(durationSec);
  const sizeBytes = ("sizeBytes" in thumbnail ? thumbnail.sizeBytes : null) ?? knownSizeBytes ?? null;
  const sizeLabel = sizeBytes != null && Number.isFinite(sizeBytes) ? formatAttachmentSize(sizeBytes) : null;
  const kindLabel = MEDIA_KIND_LABEL[kind];
  const spoken = [kindLabel.charAt(0).toUpperCase() + kindLabel.slice(1), name, corner, sizeLabel].filter(Boolean).join(", ");

  const scrub = (event: PointerEvent<HTMLElement>) => {
    const video = videoRef.current;
    if (!video || !Number.isFinite(video.duration) || video.duration <= 0) return;
    const box = event.currentTarget.getBoundingClientRect();
    const fraction = Math.min(1, Math.max(0, (event.clientX - box.left) / Math.max(1, box.width)));
    video.currentTime = fraction * video.duration;
  };

  return (
    <>
      <div
        className={cn(
          ATTACHMENT_TILE_CLASS,
          toneClassName,
          highlighted ? LINKED_HOVER_CLASS : null,
        )}
        data-chat-attachment-path={attachment.path}
        data-chat-media-kind={kind}
        {...linkedHoverHandlers(onHoverChange)}
      >
        <button
          type="button"
          className="block h-full w-full p-0 focus:outline-none focus:ring-1 focus:ring-white/30"
          title={sizeLabel ? `${name} — ${sizeLabel}` : name}
          aria-label={`Open ${spoken}`}
          data-chat-image-attachment-focus-target="true"
          onKeyDown={(event) => handleImageAttachmentKeyDown(event, {
            onRemove: () => onRemove(attachment.path),
            onFocusPrompt,
          })}
          onClick={preview.open}
          onPointerMove={thumbnail.state === "video" ? scrub : undefined}
          onPointerLeave={thumbnail.state === "video" ? () => {
            if (videoRef.current) videoRef.current.currentTime = posterTimeRef.current;
          } : undefined}
        >
          {thumbnail.state === "video" ? (
            <video
              ref={videoRef}
              src={thumbnail.url}
              muted
              playsInline
              preload="auto"
              className="pointer-events-none h-full w-full object-cover"
              aria-hidden
              onLoadedMetadata={(event) => {
                const video = event.currentTarget;
                const duration = Number.isFinite(video.duration) ? video.duration : null;
                setDurationSec(duration);
                // A frame a little way in: the first one is often black.
                posterTimeRef.current = duration ? Math.min(1, duration * 0.1) : 0;
                video.currentTime = posterTimeRef.current;
              }}
              onError={markFailed}
            />
          ) : thumbnail.state === "pdf" ? (
            <img src={thumbnail.imageUrl} alt="" className="h-full w-full bg-white object-cover object-top" draggable={false} />
          ) : thumbnail.state === "audio" && thumbnail.peaks ? (
            <span className="flex h-full w-full items-center justify-center gap-px bg-black/18 px-1.5 pb-3 pt-2" aria-hidden>
              {thumbnail.peaks.map((peak, index) => (
                <span
                  // Bars never reorder; the index is the bar.
                  key={index}
                  className="w-[1.5px] rounded-full bg-current opacity-75"
                  style={{ height: `${Math.max(8, Math.round(peak * 100))}%` }}
                />
              ))}
            </span>
          ) : thumbnail.state === "loading" ? (
            <span className="flex h-full w-full animate-pulse items-center justify-center bg-black/18 text-current/45" aria-hidden>
              <Icon size={18} weight="bold" />
            </span>
          ) : (
            <span className="flex h-full w-full flex-col items-center justify-center gap-0.5 bg-black/18 px-1 text-current/65" aria-hidden>
              <Icon size={thumbnail.state === "audio" ? 18 : 16} weight="bold" />
              {thumbnail.state === "fallback" ? (
                <>
                  <span className="w-full truncate text-center text-[8px] leading-tight text-current/80">{name}</span>
                  {sizeLabel ? <span className="text-[7px] leading-none tabular-nums text-current/55">{sizeLabel}</span> : null}
                </>
              ) : null}
            </span>
          )}
        </button>
        {thumbnail.state === "video" ? (
          <span className="pointer-events-none absolute left-1 top-1 inline-flex h-3.5 w-3.5 items-center justify-center rounded-full bg-black/60 text-white/90" aria-hidden>
            <Play size={7} weight="fill" />
          </span>
        ) : null}
        {corner ? (
          <span className="pointer-events-none absolute bottom-0.5 right-0.5 rounded bg-black/65 px-1 py-px text-[8px] font-medium tabular-nums text-white/85" aria-hidden>
            {corner}
          </span>
        ) : null}
        <span className="pointer-events-none absolute inset-0 flex items-start justify-end p-1 opacity-0 transition-opacity group-focus-within/image:opacity-100 group-hover/image:opacity-100">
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
        </span>
      </div>
      {preview.element}
    </>
  );
}
