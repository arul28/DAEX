import React from "react";

/** Small: it is stretched, and a blur has no detail to lose. */
const SIZE = 128;

/**
 * A picture blurred once, into a small canvas that CSS stretches. A CSS `blur()`
 * is worked out again for every frame drawn over it; behind the song list that
 * was two thirds of the cost of a scroll frame. `blur` is a share of the width.
 */
export function BlurredArt({ src, blur, brightness = 1, className }: { src: string; blur: number; brightness?: number; className?: string }) {
  const ref = React.useRef<HTMLCanvasElement>(null);
  React.useEffect(() => {
    let live = true;
    const image = new Image();
    image.onload = () => {
      const ctx = live ? ref.current?.getContext("2d") : null;
      if (!ctx) return;
      const radius = SIZE * blur;
      // Drawn past the edges, or they would fade out.
      const past = radius * 2;
      ctx.filter = `blur(${radius}px) saturate(1.7) brightness(${brightness})`;
      ctx.drawImage(image, -past, -past, SIZE + past * 2, SIZE + past * 2);
    };
    image.src = src;
    return () => {
      live = false;
    };
  }, [src, blur, brightness]);
  // A new canvas per picture: until the new one is loaded, the old one must not show.
  return <canvas key={src} ref={ref} width={SIZE} height={SIZE} className={className} aria-hidden />;
}
