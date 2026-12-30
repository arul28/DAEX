import React, { useContext } from "react";
import { Img, staticFile } from "remotion";

export type PartCut = { w: number; h: number; d: Array<[number, string]> };
export type PartsManifest = Record<string, PartCut>;

/**
 * How much larger than the app's own size the parts around this are drawn.
 * Each part has a picture for each size at which it rests.
 */
export const Density = React.createContext(1);

export const useSnap = () => {
  const s = useContext(Density);
  return (v: number) => Math.round(v * s) / s;
};

/**
 * One captured part. `folder` is the video's folder under `public/promo/`.
 * `parts` is that video's own manifest. Pictures live at `public/promo/<folder>/<file>`.
 */
export const Shot: React.FC<{
  folder: string;
  parts: PartsManifest;
  n: string;
  x?: number;
  y?: number;
  o?: number;
  style?: React.CSSProperties;
}> = ({ folder, parts, n, x = 0, y = 0, o = 1, style }) => {
  const s = useContext(Density);
  const snap = useSnap();
  if (o <= 0) return null;
  const cut = parts[n];
  if (!cut) return null;
  const [size, file] = cut.d.find((v) => v[0] >= s - 0.002) ?? cut.d[cut.d.length - 1];
  return (
    <Img
      decoding="sync"
      src={staticFile(`promo/${folder}/${file}`)}
      style={{
        position: "absolute",
        left: snap(x),
        top: snap(y),
        width: Math.round(cut.w * size) / size,
        height: Math.round(cut.h * size) / size,
        display: "block",
        opacity: o,
        ...style,
      }}
    />
  );
};
