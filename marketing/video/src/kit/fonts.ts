import { continueRender, delayRender, staticFile } from "remotion";

let loaded = false;

/** Loads Geist and Geist Mono from public/fonts before the first frame renders. */
export function loadFonts(): void {
  if (loaded || typeof document === "undefined") return;
  loaded = true;
  const handle = delayRender("fonts");
  const faces = [
    new FontFace("Geist", `url(${staticFile("fonts/Geist-Variable.woff2")}) format("woff2")`, { weight: "100 900" }),
    new FontFace("Geist Mono", `url(${staticFile("fonts/GeistMono-Variable.woff2")}) format("woff2")`, { weight: "100 900" }),
  ];
  Promise.all(faces.map((f) => f.load()))
    .then((all) => {
      all.forEach((f) => (document.fonts as unknown as { add: (face: FontFace) => void }).add(f));
      continueRender(handle);
    })
    .catch(() => continueRender(handle));
}
