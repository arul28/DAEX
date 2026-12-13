import { useEffect, useState } from "react";
import type { AttachmentMediaKind } from "../../../shared/attachmentMedia";
import type { OpenProjectBinding } from "../../../shared/types/core";
import { createPinnedFilesApi } from "../files/v2/pinnedFilesApi";
import { FileTooLargeToStreamError, streamFileBytes } from "../files/v2/streamBytes";
import { loadPdfjs } from "../files/v2/viewers/pdfLoader";
import { requireChatPin } from "./chatMachinePin";
import { classifyMediaPath } from "./chatWorkspacePaths";

/**
 * The largest file each kind reads for its thumbnail. A larger one shows the
 * kind icon, name and size: a 56 px picture is not worth moving 50 MB over a
 * remote link and holding it in the window. Audio past its cap also gets no
 * waveform, because decoding it would hold too much memory.
 */
const THUMBNAIL_MAX_BYTES: Readonly<Record<AttachmentMediaKind, number>> = {
  audio: 25 * 1024 * 1024,
  video: 25 * 1024 * 1024,
  pdf: 15 * 1024 * 1024,
};
/**
 * The rate the decoded waveform is kept at: Chromium's lowest. 24 peak bars
 * need no more, and the kept buffer is 16 times smaller than at 48 kHz. The
 * decode itself still runs at the file's rate, so the audio cap is the guard
 * on peak memory.
 */
const WAVEFORM_SAMPLE_RATE = 3000;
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

/**
 * The longest recording that gets a waveform. `decodeAudioData` holds the
 * whole recording as PCM at its own rate while it decodes (5 min of 48 kHz
 * stereo is about 115 MB), so a longer one shows only its length.
 */
const WAVEFORM_MAX_SECONDS = 5 * 60;
/** How long the audio element may take to report a length. */
const AUDIO_METADATA_TIMEOUT_MS = 10_000;

/** The length from the audio element's metadata, without decoding; null when it cannot tell. */
function audioDuration(bytes: Uint8Array<ArrayBuffer>, mimeType: string): Promise<number | null> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(new Blob([bytes], { type: mimeType }));
    const audio = document.createElement("audio");
    const finish = (value: number | null) => {
      window.clearTimeout(timer);
      audio.removeAttribute("src");
      audio.load();
      URL.revokeObjectURL(url);
      resolve(value);
    };
    const timer = window.setTimeout(() => finish(null), AUDIO_METADATA_TIMEOUT_MS);
    audio.preload = "metadata";
    audio.onloadedmetadata = () => finish(Number.isFinite(audio.duration) ? audio.duration : null);
    audio.onerror = () => finish(null);
    audio.src = url;
  });
}

async function decodeAudio(
  bytes: Uint8Array<ArrayBuffer>,
  mimeType: string,
): Promise<{ peaks: number[] | null; durationSec: number | null }> {
  const durationSec = await audioDuration(bytes, mimeType);
  if (durationSec == null || durationSec > WAVEFORM_MAX_SECONDS) return { peaks: null, durationSec };
  // Decoding resamples to the context's rate; the one frame of length is unused.
  const context = new OfflineAudioContext(1, 1, WAVEFORM_SAMPLE_RATE);
  // `decodeAudioData` detaches the buffer it gets; the bytes are not used after.
  const buffer = await context.decodeAudioData(bytes.buffer);
  return {
    peaks: waveformPeaks(buffer.getChannelData(0), WAVEFORM_BARS),
    durationSec: Number.isFinite(buffer.duration) ? buffer.duration : null,
  };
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
          { refuseOverBytes: THUMBNAIL_MAX_BYTES[kind], isCancelled: () => cancelled },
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
          const audio = await decodeAudio(bytes, mimeType);
          if (!cancelled) setPreview({ state: "audio", ...audio, sizeBytes });
        }
      } catch (error) {
        // A file over its cap, or one this computer cannot decode: the plain tile.
        if (error instanceof FileTooLargeToStreamError) sizeBytes = error.totalSize;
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
