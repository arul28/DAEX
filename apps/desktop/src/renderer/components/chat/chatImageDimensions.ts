import type { CSSProperties } from "react";
import { registerAccountOwnedCache } from "../../state/accountOwnedCaches";
import { LRUCache } from "./lruCache";

export type ChatImageDimensions = {
  width: number;
  height: number;
};

const MAX_REMEMBERED_IMAGE_DIMENSIONS = 512;
const dimensionsByKey = new LRUCache<string, ChatImageDimensions>(MAX_REMEMBERED_IMAGE_DIMENSIONS);

registerAccountOwnedCache("chat: image dimensions", () => {
  dimensionsByKey.clear();
});

export function peekChatImageDimensions(key: string | null | undefined): ChatImageDimensions | null {
  if (!key) return null;
  return dimensionsByKey.get(key) ?? null;
}

export function rememberChatImageDimensions(
  key: string | null | undefined,
  width: number,
  height: number,
): void {
  if (!key || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return;
  const roundedW = Math.round(width);
  const roundedH = Math.round(height);
  dimensionsByKey.set(key, { width: roundedW, height: roundedH });
}

export function proofImageDimensionsKey(artifactId: string): string {
  return `proof:${artifactId}`;
}

/**
 * Compute an exact aspect-ratio box style from remembered natural image
 * dimensions so remounted or still-loading chat images hold their true height
 * instead of popping from 0 px or a narrow strip to 360-440 px and jumping
 * the scroll position.
 */
export function reservedChatImageStyle(
  dims: ChatImageDimensions | null | undefined,
  options: { maxHeightPx: number; maxWidthPx?: number },
): CSSProperties | undefined {
  if (!dims || dims.width <= 0 || dims.height <= 0) return undefined;
  const maxWidthByHeight = Math.round((options.maxHeightPx * dims.width) / dims.height);
  const widthCap = options.maxWidthPx != null
    ? Math.min(dims.width, maxWidthByHeight, options.maxWidthPx)
    : Math.min(dims.width, maxWidthByHeight);
  return {
    aspectRatio: `${dims.width} / ${dims.height}`,
    width: `${Math.max(1, widthCap)}px`,
    maxWidth: "100%",
    maxHeight: `${options.maxHeightPx}px`,
  };
}

export function reservedProofImageStyle(
  artifactId: string,
  compact = false,
): CSSProperties | undefined {
  return reservedChatImageStyle(
    peekChatImageDimensions(proofImageDimensionsKey(artifactId)),
    { maxHeightPx: compact ? 300 : 440, maxWidthPx: 720 },
  );
}
