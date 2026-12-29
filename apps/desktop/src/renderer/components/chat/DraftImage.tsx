import { Image } from "@phosphor-icons/react";
import React, { useEffect, useRef, useState } from "react";
import type { AgentChatFileRef, OpenProjectBinding } from "../../../shared/types";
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
  binding,
  available,
  className,
  fit = "cover",
  alt = "",
}: {
  attachment: AgentChatFileRef;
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
  const [loaded, setLoaded] = useState<{ key: string; src: string | null; failed: boolean }>(() => ({
    key: imageKey,
    src: readable
      ? directUrl ?? (attachment.type === "image" ? peekAttachmentImageDataUrl(attachment.path, binding) : null)
      : null,
    failed: false,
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

  useEffect(() => {
    if (!readable || !inView) return undefined;
    if (directUrl !== null) {
      setLoaded({ key: imageKey, src: directUrl, failed: false });
      return undefined;
    }
    const cached = peekAttachmentImageDataUrl(attachment.path, binding);
    if (cached) {
      setLoaded({ key: imageKey, src: cached, failed: false });
      return undefined;
    }
    let cancelled = false;
    void readAttachmentImageDataUrl(attachment.path, binding)
      .then(({ dataUrl }) => {
        if (!cancelled) setLoaded({ key: imageKey, src: dataUrl, failed: false });
      })
      .catch(() => {
        if (!cancelled) setLoaded({ key: imageKey, src: null, failed: true });
      });
    return () => { cancelled = true; };
    // `imageKey` covers the attachment's identity and machine; the objects
    // themselves are new on every list refresh and must not re-read.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [imageKey, inView, readable]);

  const src = readable && loaded.key === imageKey && !loaded.failed ? loaded.src : null;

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
          onError={() => setLoaded({ key: imageKey, src: null, failed: true })}
        />
      ) : (
        <Image size={14} aria-hidden />
      )}
    </span>
  );
}
