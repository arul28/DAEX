// Adapted from Dictation Dune by Louis Studios (studios.lou15.com).
// Capture belongs to the app. This canvas never requests a microphone or
// gates the text on an animation, and only runs while visible.
import React, { useLayoutEffect, useRef } from "react";
import { globalVoiceRecorder, useDictation } from "../../services/globalVoiceRecorder";

const glyphs = "·:~+/jtxaMW#";
const FLIGHT_MS = 230;

type Flight = { born: number; x: number; y: number };

export function DictationDune() {
  const text = useDictation((s) => s.preview);
  const phase = useDictation((s) => s.capture?.phase);
  const canvas = useRef<HTMLCanvasElement>(null);
  const tail = useRef<HTMLSpanElement>(null);
  const flight = useRef<Flight | null>(null);

  useLayoutEffect(() => {
    const end = tail.current;
    const surface = canvas.current;
    if (!end || !surface || !text) return;
    const scroll = end.parentElement!;
    scroll.scrollTop = scroll.scrollHeight;
    const rect = end.getClientRects();
    const last = rect[rect.length - 1];
    if (!last) return;
    const bounds = surface.getBoundingClientRect();
    flight.current = {
      born: performance.now(),
      x: last.right - bounds.left - Math.min(16, last.width / 2),
      y: last.bottom - bounds.top,
    };
  }, [text]);

  useLayoutEffect(() => {
    const surface = canvas.current;
    const ctx = surface?.getContext("2d");
    if (!surface || !ctx) return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
    let frame = 0;
    let visible = false;
    let width = 0, height = 0, last = 0, level = 0;

    const draw = (now: number) => {
      frame = 0;
      if (!visible || document.hidden || !width) return;
      const animate = !reduced.matches && phase === "recording";
      if (animate) frame = requestAnimationFrame(draw);
      if (animate && now - last < 32) return;
      last = now;
      ctx.clearRect(0, 0, width, height);
      const time = animate ? now / 1000 : 0;
      level += ((animate ? globalVoiceRecorder.level : 0) - level) * 0.32;
      const strength = Math.sqrt(level);
      const mid = width / 2;
      const span = Math.min(166, mid - 4);
      // A quiet baseline, with a denser ridge that leans into each syllable.
      const peak = Math.sin(time * 4) * strength * 9;
      for (let x = -span; x <= span; x += 5) {
        const u = Math.abs(x - peak) / Math.max(1, span);
        const ridge = Math.pow(Math.max(0, 1 - u * 1.7), 2.5);
        const wave = Math.sin(x * 0.14 + time * 9) + Math.cos(x * 0.38 - time * 6);
        const h = 0.6 + ridge * (1 + strength * (5 + wave * 0.7));
        for (let row = 0; row < h; row++) {
          const density = Math.max(0, Math.min(1, (h - row) / 4 + wave * 0.12));
          ctx.globalAlpha = (1 - Math.min(1, u) ** 3) * (0.25 + density * 0.7);
          ctx.fillText(glyphs[Math.floor(density * (glyphs.length - 1))]!, mid + x, height - 2 - row * 6);
        }
      }
      const word = flight.current;
      if (!animate || !word) return;
      for (let i = 0; i < 24; i++) {
        const t = (now - word.born - i * 3) / FLIGHT_MS;
        if (t < 0 || t >= 1) continue;
        const x = mid + (word.x - mid) * t * t + Math.sin(i * 13) * (1 - t) * 10;
        const y = word.y + (height - 12 - word.y) * (1 - t) ** 2 + Math.cos(i * 7) * 3;
        ctx.globalAlpha = Math.sin(t * Math.PI) * 0.8;
        ctx.fillRect(x, y, 1.5, 1.5);
      }
    };

    const refresh = () => {
      cancelAnimationFrame(frame);
      const ratio = Math.min(devicePixelRatio, 2);
      width = surface.clientWidth;
      height = surface.clientHeight;
      surface.width = Math.round(width * ratio);
      surface.height = Math.round(height * ratio);
      ctx.scale(ratio, ratio);
      ctx.fillStyle = getComputedStyle(surface).color;
      ctx.font = "600 8px ui-monospace, Menlo, monospace";
      ctx.textAlign = "center";
      frame = requestAnimationFrame(draw);
    };
    const resize = new ResizeObserver(refresh);
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      refresh();
    });
    resize.observe(surface);
    observer.observe(surface);
    document.addEventListener("visibilitychange", refresh);
    reduced.addEventListener("change", refresh);
    return () => {
      cancelAnimationFrame(frame);
      resize.disconnect();
      observer.disconnect();
      document.removeEventListener("visibilitychange", refresh);
      reduced.removeEventListener("change", refresh);
    };
  }, [phase]);

  const split = text.match(/(?:^|\s)\S+(?:\s+\S+)?$/u)?.index ?? 0;
  return (
    <div className="relative mx-4 pt-2.5 pb-11 text-start font-sans text-[length:calc(var(--chat-font-size)*13/14)] leading-[1.6] text-fg/90">
      <div className="max-h-[6.4em] min-h-[1.6em] overflow-y-auto break-words" dir="auto"
        data-ph-mask="" aria-label="Dictation preview" role="status" aria-atomic="false">
        {text.slice(0, split)}
        <span ref={tail} className="text-fg/60">{text.slice(split) || (phase === "starting" ? "Opening microphone…" : phase === "recording" ? "Listening…" : "Finishing…")}</span>
      </div>
      <canvas ref={canvas} className="pointer-events-none absolute inset-0 h-full w-full text-fg" aria-hidden />
    </div>
  );
}
