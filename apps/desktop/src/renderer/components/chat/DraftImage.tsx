import { Image } from "@phosphor-icons/react";
import React, { useEffect, useRef, useState } from "react";
import type { AgentChatFileRef, DraftEntry, OpenProjectBinding } from "../../../shared/types";
import { peekAttachmentImageDataUrl, readAttachmentImageDataUrl } from "../../lib/attachmentImage";
import { cn } from "../ui/cn";

/**
 * One draft image, read only when it is on screen and only from the machine
 * that holds the draft.
 *
 * - `available: false` (the image lives on another machine) never reads: the
 *   path names a file there, and here it is missing or a different file.
 * - The read waits until the tile scrolls into view, so opening a long list
 *   does not pull every image over the runtime socket.
 * - The picture is keyed by machine, path and URL. A tile that is reused for
 *   another image or another machine never shows the old picture meanwhile.
 */
export function DraftImage({
  attachment,
  imageRefreshKey,
  binding,
  available,
  className,
  fit = "cover",
  alt = "",
}: {
  attachment: AgentChatFileRef;
  /** The last accepted list, including while a detail keeps its original entry. */
  imageRefreshKey: readonly DraftEntry[];
  binding: OpenProjectBinding | null;
  available: boolean;
  className?: string;
  fit?: "cover" | "contain";
  alt?: string;
}) {
  const directUrl = attachment.type === "image-url" ? attachment.url : null;
  const readable = available && (directUrl !== null || attachment.type === "image");
  const imageKey = `${binding?.key ?? ""}\u0000${attachment.type}\u0000${attachment.path}\u0000${directUrl ?? ""}`;
  const holderRef = useRef<HTMLSpanElement>(null);
  const [inView, setInView] = useState(() => typeof IntersectionObserver !== "function");
  const [loaded, setLoaded] = useState<{ key: string; src: string | null; failedAt?: readonly DraftEntry[] }>(() => ({
    key: imageKey,
    src: readable
      ? directUrl ?? (attachment.type === "image" ? peekAttachmentImageDataUrl(attachment.path, binding) : null)
      : null,
  }));

  useEffect(() => {
    if (inView || !readable) return undefined;
    const node = holderRef.current;
    if (!node || typeof IntersectionObserver !== "function") {
      setInView(true);
      return undefined;
    }
    const observer = new IntersectionObserver((records) => {
      if (records.some((record) => record.isIntersecting)) {
        setInView(true);
        observer.disconnect();
      }
    }, { rootMargin: "80px" });
    observer.observe(node);
    return () => observer.disconnect();
  }, [inView, readable]);

  // Retry a failed read once on a fresh list. A refresh during a read leaves
  // it running; if it fails, its older list lets the new one try immediately.
  const needsRead = loaded.key !== imageKey || (loaded.src === null && loaded.failedAt !== imageRefreshKey);
  useEffect(() => {
    if (!readable || !inView || !needsRead) return undefined;
    if (directUrl !== null) {
      setLoaded({ key: imageKey, src: directUrl });
      return undefined;
    }
    const cached = peekAttachmentImageDataUrl(attachment.path, binding);
    if (cached) {
      setLoaded({ key: imageKey, src: cached });
      return undefined;
    }
    let cancelled = false;
    void readAttachmentImageDataUrl(attachment.path, binding)
      .then(({ dataUrl }) => {
        if (!cancelled) setLoaded({ key: imageKey, src: dataUrl });
      })
      .catch(() => {
        if (!cancelled) setLoaded({ key: imageKey, src: null, failedAt: imageRefreshKey });
      });
    return () => { cancelled = true; };
    // `imageKey` covers the attachment's identity and machine; the objects
    // themselves are new on every list refresh and must not re-read.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [imageKey, inView, readable, needsRead, loaded.failedAt]);

  const src = readable && loaded.key === imageKey ? loaded.src : null;

  return (
    <span
      ref={holderRef}
      className={cn(
        "flex shrink-0 items-center justify-center overflow-hidden bg-black/25 text-muted-fg/35",
        className,
      )}
    >
      {src ? (
        <img
          src={src}
          alt={alt}
          className={cn("h-full w-full", fit === "cover" ? "object-cover" : "object-contain")}
          draggable={false}
          onError={() => setLoaded({ key: imageKey, src: null, failedAt: imageRefreshKey })}
        />
      ) : (
        <Image size={14} aria-hidden />
      )}
    </span>
  );
}
