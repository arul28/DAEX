import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import {
  ArrowClockwise,
  CircleNotch,
  File,
  FilmStrip,
  Image as ImageIcon,
  Pause,
  Play,
  SpeakerHigh,
  SpeakerSlash,
} from "@phosphor-icons/react";
import type { OpenProjectBinding } from "../../../shared/types/core";
import { createPinnedFilesApi } from "../files/v2/pinnedFilesApi";
import { requireChatPin } from "./chatMachinePin";
import { streamFileBytes } from "../files/v2/streamBytes";
import { formatMediaDuration } from "./mediaDuration";
import { cn } from "../ui/cn";
import { isPathEqualOrDescendant, isWindowsAbsolutePath } from "../../lib/pathUtils";
import { useChatRuntimeScope } from "./ChatRuntimeScope";
import { classifyMediaPath, parseWorkspacePathLocation } from "./chatWorkspacePaths";
import { threadMediaAttributes } from "./threadCommentAnchors";
import {
  inlineMediaFilename,
  inlineMediaKind,
  inlineMediaMime,
  INLINE_AUDIO_MAX_BYTES,
  INLINE_IMAGE_MAX_BYTES,
  INLINE_VIDEO_MAX_BYTES,
  type InlineMediaKind,
} from "./chatInlineMediaUtils";
import {
  isAccountOwnedCopyKey,
  isReadStillOwned,
  registerAccountOwnedCache,
  useAccountOwnedReadEpoch,
  useOnAccountOwnedDrop,
} from "../../state/accountOwnedCaches";
import { accountReadStamp } from "../../state/accountScopedStorage";
import { registerChatCacheCompactor } from "../../lib/chatCacheCompaction";
import { LRUCache } from "./lruCache";
import {
  peekChatImageDimensions,
  rememberChatImageDimensions,
  reservedChatImageStyle,
} from "./chatImageDimensions";

type MediaTarget = {
  workspaceId: string;
  relativePath: string;
};
type Resolution = MediaTarget | null;

/**
 * Bounded, account-scoped caches for inline workspace media so virtualized
 * remounts, scrollback, and chat switches paint cached images synchronously
 * (0 ms, 0 RPCs, 0 layout jump) instead of re-probing and re-streaming files
 * over DAEX Cloud on every mount.
 */
const MAX_RESOLVED_MEDIA_TARGETS = 256;
type CachedMediaTargetEntry = { target: MediaTarget; pinKey: string | null };
const resolvedMediaTargetCache = new LRUCache<string, CachedMediaTargetEntry>(MAX_RESOLVED_MEDIA_TARGETS);

const INLINE_IMAGE_BLOB_CACHE_MAX_BYTES = 32 * 1024 * 1024;
const IDLE_INLINE_IMAGE_BLOB_CACHE_MAX_BYTES = 16 * 1024 * 1024;
type CachedInlineImageBlob = {
  url: string;
  bytes: number;
  pinKey: string | null;
  refCount: number;
  evicted: boolean;
  revoked: boolean;
};
type InFlightInlineImage = {
  pinKey: string | null;
  waiters: number;
  settled: boolean;
  promise: Promise<CachedInlineImageBlob | null>;
};
const inlineImageBlobCache = new Map<string, CachedInlineImageBlob>();
const inlineImageInFlight = new Map<string, InFlightInlineImage>();
let inlineImageBlobCacheBytes = 0;

function mediaTargetCacheKey(pinKey: string | null | undefined, laneId: string | null, src: string): string {
  return `${pinKey ?? "bound"}\0${laneId ?? ""}\0${src}`;
}

function inlineImageCacheKey(
  pinKey: string | null | undefined,
  target: MediaTarget,
  cacheVersion?: string | null,
): string {
  const version = cacheVersion ? `\0${cacheVersion}` : "";
  return `${pinKey ?? "bound"}\0${target.workspaceId}\0${target.relativePath}${version}`;
}

function peekCachedMediaTarget(key: string): MediaTarget | null {
  return resolvedMediaTargetCache.get(key)?.target ?? null;
}

function rememberCachedMediaTarget(key: string, target: MediaTarget, pinKey: string | null): void {
  resolvedMediaTargetCache.set(key, { target, pinKey });
}

function peekCachedInlineImageEntry(key: string): CachedInlineImageBlob | null {
  const hit = inlineImageBlobCache.get(key);
  if (!hit) return null;
  inlineImageBlobCache.delete(key);
  inlineImageBlobCache.set(key, hit);
  return hit;
}

function retainInlineImageEntry(entry: CachedInlineImageBlob): void {
  entry.refCount += 1;
}

function revokeInlineImageEntry(entry: CachedInlineImageBlob): void {
  if (entry.revoked) return;
  entry.revoked = true;
  URL.revokeObjectURL(entry.url);
}

function releaseInlineImageEntry(entry: CachedInlineImageBlob): void {
  entry.refCount = Math.max(0, entry.refCount - 1);
  if (entry.evicted && entry.refCount === 0) {
    revokeInlineImageEntry(entry);
  }
}

function evictInlineImageEntry(key: string, entry: CachedInlineImageBlob): void {
  inlineImageBlobCache.delete(key);
  inlineImageBlobCacheBytes = Math.max(0, inlineImageBlobCacheBytes - entry.bytes);
  entry.evicted = true;
  if (entry.refCount === 0) {
    revokeInlineImageEntry(entry);
  }
}

function trimInlineImageBlobCache(limitBytes: number, keepKey?: string): void {
  for (const [oldestKey, oldest] of [...inlineImageBlobCache.entries()]) {
    if (inlineImageBlobCacheBytes <= limitBytes || inlineImageBlobCache.size <= 1) break;
    if (oldestKey === keepKey) continue;
    evictInlineImageEntry(oldestKey, oldest);
  }
}

function storeCachedInlineImageBlob(
  key: string,
  url: string,
  bytes: number,
  pinKey: string | null,
  initialRefCount = 0,
): CachedInlineImageBlob {
  const existing = inlineImageBlobCache.get(key);
  if (existing) {
    evictInlineImageEntry(key, existing);
  }
  const entry: CachedInlineImageBlob = {
    url,
    bytes,
    pinKey,
    refCount: initialRefCount,
    evicted: false,
    revoked: false,
  };
  inlineImageBlobCache.set(key, entry);
  inlineImageBlobCacheBytes += bytes;
  trimInlineImageBlobCache(INLINE_IMAGE_BLOB_CACHE_MAX_BYTES, key);
  return entry;
}

registerAccountOwnedCache("chat: inline media", () => {
  resolvedMediaTargetCache.deleteMatching((_key, value) => isAccountOwnedCopyKey(value.pinKey));
  for (const [key, pending] of [...inlineImageInFlight.entries()]) {
    if (isAccountOwnedCopyKey(pending.pinKey)) inlineImageInFlight.delete(key);
  }
  for (const [key, entry] of [...inlineImageBlobCache.entries()]) {
    if (isAccountOwnedCopyKey(entry.pinKey)) evictInlineImageEntry(key, entry);
  }
});

registerChatCacheCompactor(() => trimInlineImageBlobCache(IDLE_INLINE_IMAGE_BLOB_CACHE_MAX_BYTES));

function InlineMediaPlaceholder({
  kind,
  reservedStyle,
  className,
  nodeRef,
  extraProps,
}: {
  kind: InlineMediaKind;
  reservedStyle?: CSSProperties;
  className?: string;
  nodeRef?: React.RefObject<HTMLSpanElement>;
  extraProps?: Record<string, string> | null;
}) {
  const fallbackSize = kind === "image" ? "h-36 w-56" : "h-10 w-56";
  return (
    <span
      ref={nodeRef}
      className={cn(
        "block max-w-full animate-pulse rounded-xl bg-(color:--chat-ink)/[0.06]",
        reservedStyle ? null : fallbackSize,
        className,
      )}
      style={reservedStyle}
      {...extraProps}
    />
  );
}

/** Players that may be sounding; starting one pauses the rest. */
const activeAudioPlayers = new Set<HTMLAudioElement>();
const PLAYBACK_RATES = [1, 1.5, 2] as const;
const MEDIA_CHIP_CLASS = cn(
  "inline-flex max-w-full items-center gap-2 rounded-lg border border-(color:--chat-ink)/[0.1]",
  "bg-(color:--chat-ink)/[0.04] px-2.5 text-xs",
);

/**
 * The path a send on the chat's machine accepts for this media: a relative one
 * (read against the chat's lane there), or an absolute one inside the project
 * or the chat's lane. Null for anything else, such as a file in another
 * workspace, which the send would refuse.
 */
function mediaAttachPath(src: string, roots: ReadonlyArray<string | null>): string | null {
  const path = parseWorkspacePathLocation(src)?.path;
  if (!path) return null;
  if (!path.startsWith("/") && !isWindowsAbsolutePath(path)) return path;
  return roots.some((root) => root && isPathEqualOrDescendant(path, root)) ? path : null;
}

/** Render one local markdown media reference after it approaches the viewport. */
export function ChatInlineMedia({
  src,
  alt = "",
  pin,
  laneId,
  cacheVersion,
  onOpen,
}: {
  src: string;
  alt?: string;
  pin: OpenProjectBinding | null;
  laneId: string | null;
  cacheVersion?: string | null;
  onOpen: (path: string) => void;
}) {
  const { ref, near } = useNearViewport<HTMLSpanElement>();
  const scope = useChatRuntimeScope();
  const kind = inlineMediaKind(src);
  const name = inlineMediaFilename(src);
  const pinKey = pin?.key ?? null;
  const accountEpoch = useAccountOwnedReadEpoch(pinKey);
  const targetKey = mediaTargetCacheKey(pinKey, laneId, src);
  const [resolutionState, setResolutionState] = useState<{
    key: string;
    target: Resolution;
    resolved: boolean;
    // No root of this project holds the path (a file in /tmp, another repo):
    // the file may well exist, but chat only reads inside the project.
    outside: boolean;
  }>(() => {
    const hit = peekCachedMediaTarget(targetKey);
    return { key: targetKey, target: hit, resolved: hit != null, outside: false };
  });

  useOnAccountOwnedDrop(pinKey, () => {
    setResolutionState({ key: "", target: null, resolved: false, outside: false });
  });

  useEffect(() => {
    const hit = peekCachedMediaTarget(targetKey);
    if (hit) {
      setResolutionState({ key: targetKey, target: hit, resolved: true, outside: false });
      return;
    }
    if (!near) return;
    let cancelled = false;
    const stamp = accountReadStamp();
    setResolutionState({ key: targetKey, target: null, resolved: false, outside: false });
    void classifyMediaPath({ path: src, pin, laneId })
      .then(async (media) => {
        if (cancelled || !isReadStillOwned(pinKey, stamp)) return;
        let next: Resolution = null;
        let nextOutside = false;
        if (media.kind === "resolved") {
          next = media.target;
          await createPinnedFilesApi(requireChatPin(pin)).readFileRange({
            workspaceId: next.workspaceId,
            path: next.relativePath,
            offset: 0,
            length: 1,
          });
          if (!cancelled && isReadStillOwned(pinKey, stamp)) {
            rememberCachedMediaTarget(targetKey, next, pinKey);
          }
        } else {
          nextOutside = media.kind === "outside";
        }
        if (!cancelled && isReadStillOwned(pinKey, stamp)) {
          setResolutionState({ key: targetKey, target: next, resolved: true, outside: nextOutside });
        }
      })
      .catch((error: unknown) => {
        if (cancelled || !isReadStillOwned(pinKey, stamp)) return;
        console.warn(`[chat-media] couldn't resolve ${src}`, error);
        setResolutionState({ key: targetKey, target: null, resolved: true, outside: false });
      });
    return () => {
      cancelled = true;
    };
    // Pin identity is intentionally the machine key: recreated bindings for the
    // same machine must not restart resolution.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [near, targetKey, accountEpoch]);

  const open = useCallback(() => onOpen(src), [onOpen, src]);
  // Marked in every state, so a comment keeps its place while a remounted row
  // loads its picture again. Only a file that shows can be attached.
  const markMedia = (attach: boolean) => (kind === "image" || kind === "video"
    ? threadMediaAttributes({
      kind,
      source: src,
      label: alt || name,
      attachPath: attach ? mediaAttachPath(src, [scope.rootPath, scope.laneWorktreePath]) : null,
    })
    : null);
  const stateMatches = resolutionState.key === targetKey;
  const cachedTarget = stateMatches ? null : peekCachedMediaTarget(targetKey);
  const effectiveTarget = stateMatches ? resolutionState.target : cachedTarget;
  const effectiveResolved = stateMatches ? resolutionState.resolved : cachedTarget != null;
  const effectiveOutside = stateMatches ? resolutionState.outside : false;
  const dimsKey = `inline:${targetKey}${cacheVersion ? `\0${cacheVersion}` : ""}`;
  if (!effectiveResolved) {
    const rememberedDims = kind === "image" ? peekChatImageDimensions(dimsKey) : null;
    const reservedStyle = reservedChatImageStyle(rememberedDims, { maxHeightPx: 360 });
    return (
      <InlineMediaPlaceholder
        kind={kind}
        reservedStyle={reservedStyle}
        className="my-3"
        nodeRef={ref}
        extraProps={markMedia(false)}
      />
    );
  }
  if (!effectiveTarget) {
    return (
      <span ref={ref} className="my-3 block" {...markMedia(false)}>
        <MediaFileChip name={name} kind={kind} unavailable={effectiveOutside ? "outside" : "missing"} onOpen={open} />
      </span>
    );
  }

  return (
    <span ref={ref} className="my-3 block min-w-0 max-w-full" {...markMedia(true)}>
      {kind === "image" ? (
        <InlineImage
          target={effectiveTarget}
          targetCacheKey={targetKey}
          cacheVersion={cacheVersion}
          pin={pin}
          name={name}
          alt={alt}
          dimsKey={dimsKey}
          onOpen={open}
        />
      ) : null}
      {kind === "audio" ? (
        <ChatInlineAudio
          name={name}
          target={effectiveTarget}
          pin={pin}
          onOpen={open}
        />
      ) : null}
      {kind === "video" ? (
        <InlineVideo target={effectiveTarget} pin={pin} name={name} onOpen={open} />
      ) : null}
      {kind === "file" ? <MediaFileChip name={name} kind={kind} onOpen={open} /> : null}
    </span>
  );
}

/** Inline player for a sent audio attachment or markdown audio reference. */
export function ChatInlineAudio({
  name,
  attachmentPath,
  target: providedTarget,
  mimeType,
  pin,
  laneId = null,
  onOpen,
}: {
  name: string;
  attachmentPath?: string;
  target?: MediaTarget;
  mimeType?: string;
  pin: OpenProjectBinding | null;
  laneId?: string | null;
  onOpen: () => void;
}) {
  const { ref, near } = useNearViewport<HTMLSpanElement>();
  const [resolvedTarget, setResolvedTarget] = useState<Resolution>(providedTarget ?? null);
  const [resolved, setResolved] = useState(Boolean(providedTarget));

  useEffect(() => {
    if (providedTarget || !near || !attachmentPath) return;
    let cancelled = false;
    setResolvedTarget(null);
    setResolved(false);
    void classifyMediaPath({ path: attachmentPath, pin, laneId })
      .then((media) => {
        if (cancelled) return;
        setResolvedTarget(media.kind === "resolved" ? media.target : null);
        setResolved(true);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        console.warn(`[chat-media] couldn't resolve ${attachmentPath}`, error);
        setResolved(true);
      });
    return () => {
      cancelled = true;
    };
    // Pin identity is intentionally the machine key; recreated bindings for the
    // same machine must not restart resolution.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [providedTarget, near, attachmentPath, pin?.key, laneId]);

  if (!near || !resolved) {
    return (
      <span
        ref={ref}
        className="block h-11 w-full max-w-[460px] animate-pulse rounded-lg bg-(color:--chat-ink)/[0.06]"
      />
    );
  }
  if (!resolvedTarget) {
    return (
      <span ref={ref} className="block">
        <MediaFileChip name={name} kind="audio" unavailable="missing" onOpen={onOpen} />
      </span>
    );
  }
  return (
    <span ref={ref} className="block">
      <AudioPlayer
        key={pin?.key ?? "bound"}
        name={name}
        mimeType={mimeType}
        target={resolvedTarget}
        pin={pin}
        onOpen={onOpen}
      />
    </span>
  );
}

function InlineImage({
  target,
  targetCacheKey,
  cacheVersion,
  pin,
  name,
  alt,
  dimsKey,
  onOpen,
}: {
  target: MediaTarget;
  targetCacheKey: string;
  cacheVersion?: string | null;
  pin: OpenProjectBinding | null;
  name: string;
  alt: string;
  dimsKey: string;
  onOpen: () => void;
}) {
  const pinKey = pin?.key ?? null;
  const accountEpoch = useAccountOwnedReadEpoch(pinKey);
  const usePersistentCache = Boolean(cacheVersion);
  const cacheKey = inlineImageCacheKey(pinKey, target, cacheVersion);
  const [imageState, setImageState] = useState<{
    key: string;
    entry: CachedInlineImageBlob | null;
    failed: boolean;
  }>(() => ({
    key: cacheKey,
    entry: usePersistentCache ? peekCachedInlineImageEntry(cacheKey) : null,
    failed: false,
  }));

  useOnAccountOwnedDrop(pinKey, () => {
    setImageState({ key: "", entry: null, failed: false });
  });

  useEffect(() => {
    let retained: CachedInlineImageBlob | null = null;
    const hold = (entry: CachedInlineImageBlob) => {
      if (retained === entry) return;
      if (retained) releaseInlineImageEntry(retained);
      retainInlineImageEntry(entry);
      retained = entry;
    };
    const adoptRetained = (entry: CachedInlineImageBlob) => {
      if (retained === entry) {
        releaseInlineImageEntry(entry);
        return;
      }
      if (retained) releaseInlineImageEntry(retained);
      retained = entry;
    };
    const cached = usePersistentCache ? peekCachedInlineImageEntry(cacheKey) : null;
    if (cached && !cached.revoked) {
      hold(cached);
      setImageState({ key: cacheKey, entry: cached, failed: false });
      return () => {
        if (retained) releaseInlineImageEntry(retained);
      };
    }
    let cancelled = false;
    const stamp = accountReadStamp();
    setImageState({ key: cacheKey, entry: null, failed: false });
    if (!usePersistentCache) {
      // Unversioned callers (no per-message scope key) bypass persistent blob
      // reuse so rewritten workspace files never bleed stale images across
      // separate messages.
      void Promise.resolve()
        .then(() => streamFileBytes(
          createPinnedFilesApi(requireChatPin(pin)),
          target.workspaceId,
          target.relativePath,
          { maxBytes: INLINE_IMAGE_MAX_BYTES },
        ))
        .then((bytes) => {
          if (cancelled || !isReadStillOwned(pinKey, stamp)) return;
          const objectUrl = URL.createObjectURL(new Blob([bytes], { type: inlineMediaMime(name) }));
          const localEntry: CachedInlineImageBlob = {
            url: objectUrl,
            bytes: bytes.byteLength,
            pinKey,
            refCount: 1,
            evicted: true,
            revoked: false,
          };
          adoptRetained(localEntry);
          setImageState({ key: cacheKey, entry: localEntry, failed: false });
        })
        .catch((error: unknown) => {
          if (cancelled || !isReadStillOwned(pinKey, stamp)) return;
          resolvedMediaTargetCache.delete(targetCacheKey);
          console.warn(`[chat-media] couldn't load image ${target.relativePath}`, error);
          setImageState({ key: cacheKey, entry: null, failed: true });
        });
      return () => {
        cancelled = true;
        if (retained) releaseInlineImageEntry(retained);
      };
    }

    let pending = inlineImageInFlight.get(cacheKey);
    if (!pending) {
      const record: InFlightInlineImage = {
        pinKey,
        waiters: 0,
        settled: false,
        promise: Promise.resolve(null),
      };
      // Deferred so a chat with no known computer fails like a failed read.
      const promise = Promise.resolve()
        .then(() => streamFileBytes(
          createPinnedFilesApi(requireChatPin(pin)),
          target.workspaceId,
          target.relativePath,
          { maxBytes: INLINE_IMAGE_MAX_BYTES },
        ))
        .then((bytes) => {
          record.settled = true;
          if (!isReadStillOwned(pinKey, stamp)) return null;
          const objectUrl = URL.createObjectURL(new Blob([bytes], { type: inlineMediaMime(name) }));
          return storeCachedInlineImageBlob(cacheKey, objectUrl, bytes.byteLength, pinKey, record.waiters);
        })
        .finally(() => {
          record.settled = true;
          if (inlineImageInFlight.get(cacheKey)?.promise === promise) inlineImageInFlight.delete(cacheKey);
        });
      record.promise = promise;
      pending = record;
      inlineImageInFlight.set(cacheKey, pending);
    }
    const activePending = pending;
    const joinedWhileUnsettled = !activePending.settled;
    if (joinedWhileUnsettled) activePending.waiters += 1;
    let waiterReleased = false;
    void activePending.promise.then((entry) => {
      if (!entry) {
        waiterReleased = true;
        return;
      }
      if (cancelled || !isReadStillOwned(pinKey, stamp)) {
        if (joinedWhileUnsettled && !waiterReleased) {
          waiterReleased = true;
          releaseInlineImageEntry(entry);
        }
        return;
      }
      if (joinedWhileUnsettled && !waiterReleased) {
        waiterReleased = true;
        adoptRetained(entry);
      } else {
        if (entry.revoked) return;
        hold(entry);
      }
      setImageState({ key: cacheKey, entry, failed: false });
    }).catch((error: unknown) => {
      waiterReleased = true;
      if (cancelled || !isReadStillOwned(pinKey, stamp)) return;
      resolvedMediaTargetCache.delete(targetCacheKey);
      console.warn(`[chat-media] couldn't load image ${target.relativePath}`, error);
      setImageState({ key: cacheKey, entry: null, failed: true });
    });
    return () => {
      cancelled = true;
      if (joinedWhileUnsettled && !activePending.settled && !waiterReleased) {
        waiterReleased = true;
        activePending.waiters = Math.max(0, activePending.waiters - 1);
      }
      if (retained) {
        releaseInlineImageEntry(retained);
        retained = null;
      }
    };
    // PinnedFilesApi is cached by pin.key, so object identity is not a dependency.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cacheKey, targetCacheKey, name, accountEpoch, usePersistentCache]);

  const stateMatches = imageState.key === cacheKey;
  const activeEntry = stateMatches
    ? imageState.entry
    : usePersistentCache
      ? peekCachedInlineImageEntry(cacheKey)
      : null;
  const failed = stateMatches ? imageState.failed : false;
  const url = activeEntry && !activeEntry.revoked ? activeEntry.url : null;
  const rememberedStyle = reservedChatImageStyle(peekChatImageDimensions(dimsKey), { maxHeightPx: 360 });
  if (failed) return <MediaFileChip name={name} kind="image" onOpen={onOpen} />;
  if (!url) {
    return <InlineMediaPlaceholder kind="image" reservedStyle={rememberedStyle} />;
  }
  return (
    <button
      type="button"
      onClick={onOpen}
      className="block max-w-full cursor-zoom-in overflow-hidden rounded-xl text-left"
      aria-label={`Open ${name} in Files`}
    >
      <img
        src={url}
        alt={alt || name}
        className="max-h-[360px] max-w-full rounded-xl object-contain"
        style={rememberedStyle}
        onLoad={(event) => rememberChatImageDimensions(dimsKey, event.currentTarget.naturalWidth, event.currentTarget.naturalHeight)}
        // A corrupt file reaches here with an image extension; evict the broken
        // blob so a later repair retries cleanly, while ignoring transient
        // errors on entries evicted between render and effect retain.
        onError={() => {
          if (activeEntry?.revoked || (usePersistentCache && activeEntry?.evicted)) return;
          if (usePersistentCache && activeEntry && inlineImageBlobCache.get(cacheKey) === activeEntry) {
            evictInlineImageEntry(cacheKey, activeEntry);
          }
          setImageState({ key: cacheKey, entry: null, failed: true });
        }}
      />
    </button>
  );
}

function InlineVideo({
  target,
  pin,
  name,
  onOpen,
}: {
  target: MediaTarget;
  pin: OpenProjectBinding | null;
  name: string;
  onOpen: () => void;
}) {
  const [url, setUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const autoplayRef = useRef(false);
  const mountedRef = useMountedRef();

  useEffect(() => () => {
    if (url) URL.revokeObjectURL(url);
  }, [url]);
  useEffect(() => {
    if (!url || !autoplayRef.current) return;
    autoplayRef.current = false;
    // Streaming crosses an async IPC boundary, which can outlive the browser's
    // transient user activation. Keep native controls available when Chromium
    // declines this autoplay attempt.
    void videoRef.current?.play().catch(() => {});
  }, [url]);

  const play = async () => {
    setFailed(false);
    setLoading(true);
    // Dropping the previous attempt's URL revokes it through the effect above.
    setUrl(null);
    try {
      const bytes = await streamFileBytes(
        createPinnedFilesApi(requireChatPin(pin)),
        target.workspaceId,
        target.relativePath,
        { maxBytes: INLINE_VIDEO_MAX_BYTES },
      );
      // An unmounted row has no effect left to revoke the URL; never create it.
      if (!mountedRef.current) return;
      autoplayRef.current = true;
      setUrl(URL.createObjectURL(new Blob([bytes], { type: inlineMediaMime(name) })));
    } catch (error) {
      if (!mountedRef.current) return;
      console.warn(`[chat-media] couldn't load video ${target.relativePath}`, error);
      setFailed(true);
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  };

  return (
    // As wide as the chip or player, so a comment ring hugs it.
    <span className="inline-block max-w-full align-top">
      {failed ? (
        <MediaChip className="py-2 text-(color:--chat-ink)/75">
          <span className="min-w-0 truncate">Couldn’t load {name}</span>
          <button
            type="button"
            onClick={() => void play()}
            className="shrink-0 underline underline-offset-2"
          >
            Retry
          </button>
          <button
            type="button"
            onClick={onOpen}
            className="shrink-0 underline underline-offset-2"
          >
            Open in Files
          </button>
        </MediaChip>
      ) : null}
      {!url && !failed ? (
        <MediaChip className="gap-3 rounded-xl p-2.5 text-(color:--chat-ink)/80">
          <FilmStrip size={22} className="shrink-0 opacity-65" aria-hidden />
          <span className="min-w-0 flex-1 truncate text-xs font-medium" title={name}>{name}</span>
          <button
            type="button"
            onClick={() => void play()}
            disabled={loading}
            className={cn(
              "grid h-8 w-8 shrink-0 place-items-center rounded-full",
              "bg-(color:--chat-ink)/[0.08] hover:bg-(color:--chat-ink)/[0.13] disabled:opacity-55",
            )}
            aria-label={`Play ${name}`}
          >
            {loading ? <CircleNotch size={15} className="animate-spin" /> : <Play size={15} weight="fill" />}
          </button>
          <button
            type="button"
            onClick={onOpen}
            className="shrink-0 text-[10px] underline underline-offset-2"
          >
            Open in Files
          </button>
        </MediaChip>
      ) : null}
      <video
        ref={videoRef}
        hidden={!url || failed}
        src={url ?? undefined}
        controls
        preload="metadata"
        className="max-h-[360px] max-w-full rounded-xl"
        aria-label={name}
        onError={() => {
          if (videoRef.current?.src) setFailed(true);
        }}
      />
    </span>
  );
}

/** The bordered pill every inline media fallback and prompt shares. */
function MediaChip({
  className,
  title,
  onClick,
  children,
}: {
  className?: string;
  title?: string;
  /** Renders the chip itself as a button. */
  onClick?: () => void;
  children: ReactNode;
}) {
  if (onClick) {
    return (
      <button type="button" onClick={onClick} title={title} className={cn(MEDIA_CHIP_CLASS, className)}>
        {children}
      </button>
    );
  }
  return <span title={title} className={cn(MEDIA_CHIP_CLASS, className)}>{children}</span>;
}

function MediaFileChip({
  name,
  kind,
  unavailable = null,
  onOpen,
}: {
  name: string;
  kind: InlineMediaKind;
  /** Why it cannot be shown: outside every root of this project, or not readable there. */
  unavailable?: "outside" | "missing" | null;
  onOpen: () => void;
}) {
  const Icon = kind === "image" ? ImageIcon : kind === "video" ? FilmStrip : File;
  const note = unavailable === "outside"
    ? "Outside this project"
    : unavailable === "missing"
      ? "Not available on this machine"
      : "Open in Files";
  return (
    <MediaChip
      onClick={onOpen}
      title={unavailable === "outside"
        ? `${name} is outside this project, so chat can't show it`
        : unavailable ? `${name} — Not available on this machine` : `Open ${name} in Files`}
      className="py-2 text-left text-(color:--chat-ink)/78 transition-colors hover:bg-(color:--chat-ink)/[0.08]"
    >
      <Icon size={15} className="shrink-0 opacity-65" aria-hidden />
      <span className="min-w-0 truncate font-medium">{name}</span>
      <span
        className={cn(
          "shrink-0 text-[10px]",
          unavailable ? "text-(color:--chat-ink)/45" : "text-(color:--chat-ink)/55",
        )}
      >
        {note}
      </span>
    </MediaChip>
  );
}

/** Pause every other inline player and forget players no longer in the page. */
function claimAudioFocus(audio: HTMLAudioElement) {
  for (const player of activeAudioPlayers) {
    if (!player.isConnected) activeAudioPlayers.delete(player);
    else if (player !== audio) player.pause();
  }
  activeAudioPlayers.add(audio);
}

function AudioPlayer({
  name,
  mimeType,
  target,
  pin,
  onOpen,
}: {
  name: string;
  mimeType?: string;
  target: MediaTarget;
  pin: OpenProjectBinding | null;
  onOpen: () => void;
}) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const pendingLoadRef = useRef<Promise<HTMLAudioElement | null> | null>(null);
  const mountedRef = useMountedRef();
  const [url, setUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [tooLarge, setTooLarge] = useState(false);
  const [failed, setFailed] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [duration, setDuration] = useState(0);
  const [current, setCurrent] = useState(0);
  const [buffered, setBuffered] = useState(0);
  const [muted, setMuted] = useState(false);
  const [rateIndex, setRateIndex] = useState(0);

  const load = useCallback((retry = false): Promise<HTMLAudioElement | null> => {
    const audio = audioRef.current;
    if (!audio) return Promise.resolve(null);
    if (!retry && url && audio.src === url) return Promise.resolve(audio);
    if (pendingLoadRef.current) return pendingLoadRef.current;

    if (retry && url) {
      // Dropping the URL revokes it through the effect below.
      audio.removeAttribute("src");
      audio.load();
      setUrl(null);
    }
    setLoading(true);
    setFailed(false);
    setTooLarge(false);
    const request = Promise.resolve().then(() => streamFileBytes(
      createPinnedFilesApi(requireChatPin(pin)),
      target.workspaceId,
      target.relativePath,
      { maxBytes: INLINE_AUDIO_MAX_BYTES },
    )).then((bytes) => {
      // An unmounted row has no effect left to revoke the URL; never create it.
      if (!mountedRef.current) return null;
      const nextUrl = URL.createObjectURL(new Blob([bytes], { type: inlineMediaMime(name, mimeType) }));
      audio.src = nextUrl;
      setUrl(nextUrl);
      return audio;
    }).catch((error: unknown) => {
      if (!mountedRef.current) return null;
      if (error instanceof Error && /too large/i.test(error.message)) {
        setTooLarge(true);
      } else {
        console.warn(`[chat-media] couldn't load audio ${target.relativePath}`, error);
        setFailed(true);
      }
      return null;
    }).finally(() => {
      pendingLoadRef.current = null;
      if (mountedRef.current) setLoading(false);
    });
    pendingLoadRef.current = request;
    return request;
    // PinnedFilesApi is cached by pin.key, so object identity is not a dependency.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, pin?.key, target.workspaceId, target.relativePath, name, mimeType]);

  useEffect(() => () => {
    if (url) URL.revokeObjectURL(url);
  }, [url]);
  useEffect(() => {
    // The element stays mounted for the player's whole life, so capture it now:
    // React clears the ref before this cleanup runs.
    const audio = audioRef.current;
    return () => {
      if (audio) activeAudioPlayers.delete(audio);
    };
  }, []);

  const play = async (retry = false) => {
    const audio = await load(retry);
    if (!audio) return;
    claimAudioFocus(audio);
    audio.playbackRate = PLAYBACK_RATES[rateIndex]!;
    await audio.play().catch(() => setFailed(true));
  };

  const toggle = () => {
    const audio = audioRef.current;
    if (audio && !audio.paused) {
      audio.pause();
      return;
    }
    void play();
  };

  const playedPercent = duration ? Math.min(100, (current / duration) * 100) : 0;
  const bufferedPercent = duration
    ? Math.max(playedPercent, Math.min(100, (buffered / duration) * 100))
    : 0;
  const seekStyle = {
    background: `linear-gradient(to right, var(--chat-accent) 0%, var(--chat-accent) ${playedPercent}%, `
      + `color-mix(in srgb, var(--chat-accent) 32%, transparent) ${playedPercent}%, `
      + `color-mix(in srgb, var(--chat-accent) 32%, transparent) ${bufferedPercent}%, `
      + `color-mix(in srgb, var(--chat-ink) 12%, transparent) ${bufferedPercent}%, `
      + "color-mix(in srgb, var(--chat-ink) 12%, transparent) 100%)",
  };

  // The <audio> element stays mounted in every branch: Retry reloads into it,
  // and the active-player registry holds on to it.
  const audioElement = (
    <audio
      ref={audioRef}
      hidden
      preload="none"
      onPlay={() => {
        const audio = audioRef.current;
        if (!audio) return;
        claimAudioFocus(audio);
        setPlaying(true);
      }}
      onPause={() => setPlaying(false)}
      onEnded={() => setPlaying(false)}
      onError={() => {
        if (audioRef.current?.src) setFailed(true);
      }}
      onLoadedMetadata={(event) => setDuration(event.currentTarget.duration || 0)}
      onTimeUpdate={(event) => setCurrent(event.currentTarget.currentTime)}
      onProgress={(event) => {
        const media = event.currentTarget;
        if (media.buffered.length) setBuffered(media.buffered.end(media.buffered.length - 1));
      }}
    />
  );

  if (tooLarge || failed) {
    return (
      <>
        {audioElement}
        <MediaChip className="min-h-11 text-(color:--chat-ink)/72">
          <span className="min-w-0 truncate">
            {tooLarge ? "Too large to play inline" : "Couldn’t play audio"}
          </span>
          {failed ? (
            <button
              type="button"
              className="rounded p-1 hover:bg-(color:--chat-ink)/[0.08]"
              onClick={() => void play(true)}
              aria-label="Retry audio"
            >
              <ArrowClockwise size={14} />
            </button>
          ) : null}
          <button type="button" onClick={onOpen} className="shrink-0 underline underline-offset-2">Open in Files</button>
        </MediaChip>
      </>
    );
  }

  return (
    <>
      {audioElement}
      <span
        className={cn(
          "flex h-11 w-full max-w-[520px] min-w-0 items-center gap-2 rounded-lg border",
          "border-(color:--chat-ink)/[0.1] bg-(color:--chat-ink)/[0.04] px-2 text-(color:--chat-ink)/82",
        )}
      >
        <button
          type="button"
          onClick={toggle}
          disabled={loading}
          className={cn(
            "grid h-7 w-7 shrink-0 place-items-center rounded-full",
            "hover:bg-(color:--chat-ink)/[0.09] disabled:opacity-45",
          )}
          aria-label={playing ? "Pause audio" : "Play audio"}
        >
          {loading ? (
            <CircleNotch size={14} className="animate-spin" />
          ) : playing ? (
            <Pause size={14} weight="fill" />
          ) : (
            <Play size={14} weight="fill" />
          )}
        </button>
        <input
          aria-label="Seek audio"
          type="range"
          min={0}
          max={Math.max(duration, 0)}
          step="0.1"
          value={Math.min(current, duration || current)}
          onChange={(event) => {
            const audio = audioRef.current;
            if (audio) {
              audio.currentTime = Number(event.target.value);
              setCurrent(audio.currentTime);
            }
          }}
          style={seekStyle}
          className={cn(
            "h-1.5 min-w-8 flex-1 appearance-none rounded-full bg-transparent",
            "[&::-webkit-slider-runnable-track]:h-1.5 [&::-webkit-slider-runnable-track]:rounded-full",
            "[&::-webkit-slider-thumb]:-mt-0.5 [&::-webkit-slider-thumb]:h-2.5",
            "[&::-webkit-slider-thumb]:w-2.5 [&::-webkit-slider-thumb]:appearance-none",
            "[&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-(color:--chat-accent)",
            "[&::-moz-range-track]:h-1.5 [&::-moz-range-track]:rounded-full",
            "[&::-moz-range-thumb]:h-2.5 [&::-moz-range-thumb]:w-2.5",
            "[&::-moz-range-thumb]:rounded-full [&::-moz-range-thumb]:border-0",
            "[&::-moz-range-thumb]:bg-(color:--chat-accent)",
          )}
        />
        <span className="shrink-0 text-[10px] tabular-nums text-(color:--chat-ink)/56">
          {formatMediaDuration(current)} / {duration > 0 ? formatMediaDuration(duration) : "–:––"}
        </span>
        <span
          className="hidden min-w-0 max-w-[100px] truncate text-[10px] text-(color:--chat-ink)/65 sm:block"
          title={name}
        >
          {name}
        </span>
        <button
          type="button"
          onClick={() => {
            const nextMuted = !muted;
            setMuted(nextMuted);
            if (audioRef.current) audioRef.current.muted = nextMuted;
          }}
          aria-label={muted ? "Unmute audio" : "Mute audio"}
          className="grid h-7 w-7 shrink-0 place-items-center rounded hover:bg-(color:--chat-ink)/[0.09]"
        >
          {muted ? <SpeakerSlash size={14} /> : <SpeakerHigh size={14} />}
        </button>
        <button
          type="button"
          onClick={() => {
            const nextIndex = (rateIndex + 1) % PLAYBACK_RATES.length;
            setRateIndex(nextIndex);
            if (audioRef.current) audioRef.current.playbackRate = PLAYBACK_RATES[nextIndex]!;
          }}
          aria-label={`Playback speed ${PLAYBACK_RATES[rateIndex]} times`}
          className="shrink-0 rounded px-1 text-[10px] tabular-nums hover:bg-(color:--chat-ink)/[0.08]"
        >
          {PLAYBACK_RATES[rateIndex]}×
        </button>
        <button
          type="button"
          onClick={onOpen}
          aria-label={`Open ${name} in Files`}
          title="Open in Files"
          className={cn(
            "shrink-0 rounded px-1.5 py-1 text-[10px] text-(color:--chat-ink)/60",
            "hover:bg-(color:--chat-ink)/[0.08]",
          )}
        >
          Open
        </button>
      </span>
    </>
  );
}

/** Tracks whether the component is still mounted, for work that outlives it. */
function useMountedRef() {
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  return mountedRef;
}

function useNearViewport<T extends HTMLElement>() {
  const ref = useRef<T | null>(null);
  const [near, setNear] = useState(false);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    if (typeof IntersectionObserver === "undefined") {
      setNear(true);
      return;
    }
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry?.isIntersecting) return;
      setNear(true);
      observer.disconnect();
    }, { rootMargin: "320px" });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return { ref, near };
}
