import { useEffect, useState } from "react";
import type { AttachmentMediaKind } from "../../../shared/attachmentMedia";
import { MAX_CHAT_ATTACHMENT_BYTES } from "../../../shared/chatAttachmentLimits";
import type { OpenProjectBinding } from "../../../shared/types/core";
import { createPinnedFilesApi } from "../files/v2/pinnedFilesApi";
import { streamFileBytes } from "../files/v2/streamBytes";
import { loadPdfjs } from "../files/v2/viewers/pdfLoader";
import { requireChatPin } from "./chatMachinePin";
import { classifyMediaPath } from "./chatWorkspacePaths";

/** Audio over this size gets no waveform: decoding it would hold too much memory. */
const MAX_WAVEFORM_AUDIO_BYTES = 25 * 1024 * 1024;
/** Bars in a tile's waveform. */
const WAVEFORM_BARS = 24;
/** Longest side of a PDF page thumbnail: twice the 56 px tile, for sharp pixels. */
const PDF_THUMBNAIL_EDGE_PX = 112;

/**
 * What a composer media tile shows. `fallback` is the kind icon, the name and
 * the size: a bad file, an unknown codec, a locked PDF, a file this computer
 * cannot read. It is never an error, because the file still goes to the agent.
 */
export type MediaTilePreview =
  | { state: "loading" }
  | { state: "fallback"; sizeBytes: number | null }
  | { state: "video"; url: string; sizeBytes: number }
  | { state: "pdf"; imageUrl: string; pages: number; sizeBytes: number }
  | { state: "audio"; peaks: number[] | null; durationSec: number | null; sizeBytes: number };

/** Peak level of each slice of the first channel, scaled so the loudest bar is 1. */
function waveformPeaks(samples: Float32Array, bars: number): number[] {
  const slice = Math.max(1, Math.floor(samples.length / bars));
  const peaks: number[] = [];
  for (let bar = 0; bar < bars; bar += 1) {
    let peak = 0;
    const end = Math.min(samples.length, (bar + 1) * slice);
    for (let index = bar * slice; index < end; index += 1) {
      const level = Math.abs(samples[index]!);
      if (level > peak) peak = level;
    }
    peaks.push(peak);
  }
  const loudest = Math.max(...peaks);
  return loudest > 0 ? peaks.map((peak) => peak / loudest) : peaks;
}

async function decodeAudio(bytes: Uint8Array<ArrayBuffer>): Promise<{ peaks: number[] | null; durationSec: number | null }> {
  if (bytes.byteLength > MAX_WAVEFORM_AUDIO_BYTES) {
    return { peaks: null, durationSec: await mediaDuration(bytes, "audio") };
  }
  const context = new AudioContext();
  try {
    // `decodeAudioData` detaches the buffer it gets, so it gets a copy.
    const buffer = await context.decodeAudioData(bytes.slice().buffer);
    return {
      peaks: buffer.numberOfChannels ? waveformPeaks(buffer.getChannelData(0), WAVEFORM_BARS) : null,
      durationSec: Number.isFinite(buffer.duration) ? buffer.duration : null,
    };
  } finally {
    void context.close().catch(() => {});
  }
}

/** The duration from the media element's metadata, or null when it cannot play the file. */
function mediaDuration(bytes: Uint8Array<ArrayBuffer>, kind: "audio" | "video"): Promise<number | null> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(new Blob([bytes]));
    const element = document.createElement(kind);
    const finish = (value: number | null) => {
      element.removeAttribute("src");
      element.load();
      URL.revokeObjectURL(url);
      resolve(value);
    };
    element.preload = "metadata";
    element.onloadedmetadata = () => finish(Number.isFinite(element.duration) ? element.duration : null);
    element.onerror = () => finish(null);
    element.src = url;
  });
}

async function renderPdfFirstPage(bytes: Uint8Array<ArrayBuffer>): Promise<{ imageUrl: string; pages: number }> {
  const pdfjs = await loadPdfjs();
  // pdf.js moves the buffer into its worker, so it gets a copy.
  const doc = await pdfjs.getDocument({ data: bytes.slice() }).promise;
  try {
    const page = await doc.getPage(1);
    const base = page.getViewport({ scale: 1 });
    const scale = PDF_THUMBNAIL_EDGE_PX / Math.max(base.width, base.height);
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement("canvas");
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    const context = canvas.getContext("2d");
    if (!context) throw new Error("No 2D canvas.");
    await page.render({ canvasContext: context, viewport }).promise;
    return { imageUrl: canvas.toDataURL("image/png"), pages: doc.numPages };
  } finally {
    void doc.destroy();
  }
}

/**
 * The thumbnail of an audio, video or PDF attachment, made when the tile
 * mounts and freed when it unmounts. `disabled` (a personal chat, whose files
 * no project workspace holds) goes straight to the fallback.
 */
export function useMediaTilePreview(args: {
  path: string;
  kind: AttachmentMediaKind;
  mimeType: string;
  pin: OpenProjectBinding | null;
  laneId: string | null;
  disabled: boolean;
}): { preview: MediaTilePreview; markFailed: () => void } {
  const { path, kind, mimeType, pin, laneId, disabled } = args;
  const [preview, setPreview] = useState<MediaTilePreview>({ state: "loading" });

  useEffect(() => {
    let cancelled = false;
    let objectUrl: string | null = null;
    setPreview(disabled ? { state: "fallback", sizeBytes: null } : { state: "loading" });
    if (disabled) return undefined;
    void (async () => {
      let sizeBytes: number | null = null;
      try {
        const media = await classifyMediaPath({ path, pin, laneId });
        if (cancelled) return;
        if (media.kind !== "resolved") {
          setPreview({ state: "fallback", sizeBytes: null });
          return;
        }
        const bytes = await streamFileBytes(
          createPinnedFilesApi(requireChatPin(pin)),
          media.target.workspaceId,
          media.target.relativePath,
          { maxBytes: MAX_CHAT_ATTACHMENT_BYTES, isCancelled: () => cancelled },
        );
        if (cancelled) return;
        sizeBytes = bytes.byteLength;
        if (kind === "video") {
          objectUrl = URL.createObjectURL(new Blob([bytes], { type: mimeType }));
          setPreview({ state: "video", url: objectUrl, sizeBytes });
        } else if (kind === "pdf") {
          const page = await renderPdfFirstPage(bytes);
          if (!cancelled) setPreview({ state: "pdf", ...page, sizeBytes });
        } else {
          const audio = await decodeAudio(bytes);
          if (!cancelled) setPreview({ state: "audio", ...audio, sizeBytes });
        }
      } catch {
        if (!cancelled) setPreview({ state: "fallback", sizeBytes });
      }
    })();
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
    // The pin's machine key, not its identity: a re-created pin for the same
    // machine must not read the file again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, kind, mimeType, pin?.key, laneId, disabled]);

  return {
    preview,
    markFailed: () => setPreview((current) => ({
      state: "fallback",
      sizeBytes: "sizeBytes" in current ? current.sizeBytes : null,
    })),
  };
}

/** `m:ss`, or `h:mm:ss` from an hour. */
export function formatMediaDuration(totalSeconds: number): string {
  const whole = Math.max(0, Math.round(totalSeconds));
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  const seconds = String(whole % 60).padStart(2, "0");
  return hours ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}` : `${minutes}:${seconds}`;
}
