import { useLayoutEffect, useRef, type HTMLAttributes } from "react";

/**
 * Puts a live surface's own canvas on screen. The host element has no box of
 * its own, so the canvas is laid out as a direct child of the caller's
 * container, the way an `<img>` there would be.
 */
export function LiveSurfaceCanvas({
  canvas,
  canvasClassName,
  label,
  ...rest
}: {
  canvas: HTMLCanvasElement;
  canvasClassName?: string;
  label: string;
} & Omit<HTMLAttributes<HTMLDivElement>, "className" | "children">) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return undefined;
    host.replaceChildren(canvas);
    return () => {
      if (canvas.parentNode === host) canvas.remove();
    };
  }, [canvas]);
  useLayoutEffect(() => {
    canvas.className = canvasClassName ?? "";
    canvas.setAttribute("role", "img");
    canvas.setAttribute("aria-label", label);
  }, [canvas, canvasClassName, label]);
  return <div ref={hostRef} className="contents" {...rest} />;
}
