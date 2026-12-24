import React, { useEffect, useId, useMemo, useReducer, useRef, useState } from "react";
import {
  renderAvatarSvg,
  stateDefinition,
  type AvatarMood,
  type AvatarState,
  type AvatarStateDefinition,
} from "open-bot-avatar";
import {
  mountAvatar,
  type AvatarMaterial,
  type MountedAvatar,
} from "open-bot-avatar/dom";
import {
  DEFAULT_LEAD_AVATAR_COLOR,
  DEFAULT_LEAD_AVATAR_EYE_COLOR,
  fallbackLeadAvatarPreset,
  normalizeLeadAvatarMaterial,
  normalizeLeadHexColor,
  resolveLeadAvatarSpec,
  type LeadAvatarConfig,
  type LeadAvatarMaterial,
  type SessionLeadConfig,
} from "../../../shared/lead";
import { isStructurallyEqual, useStableIdentity } from "../../lib/stableIdentity";
import { cn } from "../ui/cn";
import "./leadAvatar.css";

export type { AvatarMood, AvatarState };

const ENGINE_WORKING_STATE = stateDefinition("working");

/**
 * The engine's `working` (its lean, bob, squint and darting eyes) without the
 * ribbons that sweep round it now and then. A frame with ribbons cannot reuse
 * the painted body, so it draws the whole fur again; the ring the avatar wears
 * (`LeadAvatarRing`) says "working" in their place, for no redraw at all.
 */
export const LEAD_WORKING_AVATAR_STATE: AvatarStateDefinition = {
  id: "ade-lead-working",
  pose(ctx) {
    // The engine times its sweeps, and the body's turn with them, by the
    // state's age: at 0 the first one never comes.
    return { ...ENGINE_WORKING_STATE.pose({ ...ctx, stateAge: 0 }), ribbons: 0 };
  },
};

export type LeadAvatarStateInput = {
  isLeadRunning: boolean;
  activeCrewCount: number;
  needsYou: boolean;
  hasFailed: boolean;
  /** Freshly finished (see `useFreshlyDone`), not simply at rest: it smiles and hops. */
  isDone: boolean;
  /** Snoozed, or only watching something outside the chat (a pull request, a monitor). */
  isWaiting?: boolean;
};

/**
 * What the avatar does for what its Lead and crew do. Never returns the
 * engine's `done`: that state celebrates again every six seconds for as long
 * as it is held.
 */
export function deriveLeadAvatarState({
  isLeadRunning,
  activeCrewCount,
  needsYou,
  hasFailed,
  isDone,
  isWaiting = false,
}: LeadAvatarStateInput): { state: AvatarState; mood: AvatarMood } {
  if (needsYou || hasFailed) return { state: "blocked", mood: "neutral" };
  if (isLeadRunning || activeCrewCount > 0) return { state: "working", mood: "neutral" };
  if (isWaiting) return { state: "waiting", mood: "neutral" };
  if (isDone) return { state: "idle", mood: "happy" };
  return { state: "idle", mood: "neutral" };
}

/** How long a finished Lead stays happy before it goes back to resting. */
const FRESHLY_DONE_MS = 60_000;

/** True for the first minute after a Lead at rest finished; one timer, no polling. */
export function useFreshlyDone(isDone: boolean, finishedAt: string | null | undefined): boolean {
  const finishedAtMs = isDone && finishedAt ? Date.parse(finishedAt) : Number.NaN;
  const remaining = Number.isFinite(finishedAtMs)
    ? Math.min(FRESHLY_DONE_MS, finishedAtMs + FRESHLY_DONE_MS - Date.now())
    : 0;
  const fresh = remaining > 0;
  const [, expire] = useReducer((version: number) => version + 1, 0);
  useEffect(() => {
    if (!fresh) return undefined;
    const timer = window.setTimeout(expire, remaining);
    return () => window.clearTimeout(timer);
    // `remaining` shrinks on every render; the deadline is what matters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [finishedAtMs, fresh]);
  return fresh;
}

/* Lazy material loaders so WebGL2 shaders are never loaded unless a Lead uses fluffy or glass. */
const materialCache = new Map<LeadAvatarMaterial, AvatarMaterial>();
const materialPromises = new Map<LeadAvatarMaterial, Promise<AvatarMaterial>>();

function loadMaterial(kind: LeadAvatarMaterial): Promise<AvatarMaterial> {
  if (kind === "flat") return Promise.resolve("flat");
  const cached = materialCache.get(kind);
  if (cached) return Promise.resolve(cached);
  const inflight = materialPromises.get(kind);
  if (inflight) return inflight;
  const loader = kind === "fluffy"
    ? import("open-bot-avatar/materials/fluffy").then((mod) => mod.fluffy as AvatarMaterial)
    : import("open-bot-avatar/materials/glass").then((mod) => mod.glass as AvatarMaterial);
  const promise = loader
    .then((mat) => {
      materialCache.set(kind, mat);
      return mat;
    })
    .catch(() => "flat" as AvatarMaterial);
  materialPromises.set(kind, promise);
  return promise;
}

function isSurfaceParked(el: HTMLElement | null): boolean {
  if (!el) return true;
  if (typeof document !== "undefined" && document.hidden) return true;
  return Boolean(el.closest("[data-ade-surface-hidden]"));
}

export type LeadAvatarProps = {
  lead?: SessionLeadConfig | null;
  avatar?: LeadAvatarConfig | null;
  seed?: string;
  size: number;
  state?: AvatarState;
  mood?: AvatarMood;
  /** The avatar looks at the pointer (default). One listener and one frame loop serve every avatar. */
  followPointer?: boolean;
  /** Paint one frame with the full finish and hold it. The ring still turns: it needs no redraw. */
  still?: boolean;
  /** Being drawn: the avatar stays, calm, inside a turning ring. */
  generating?: boolean;
  className?: string;
  label?: string;
};

/** Room the ring takes around the avatar on each side, px. */
function ringOutset(size: number): number {
  return size >= 40 ? 4 : 3;
}

/**
 * The ring round an avatar that is being drawn or at work. The whole SVG turns
 * as one compositor layer, so its frames cost no paint and no script.
 */
const LeadAvatarRing = React.memo(function LeadAvatarRing({
  kind,
  size,
}: {
  kind: "generating" | "working";
  size: number;
}) {
  const gradientId = `ade-lead-ring-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const outset = ringOutset(size);
  const box = size + outset * 2;
  const stroke = size >= 40 ? 2.5 : 2;
  const glow = stroke * 2;
  const center = box / 2;
  const radius = center - glow / 2;
  if (kind === "working") {
    return (
      <svg
        className="ade-lead-ring"
        data-lead-ring="working"
        viewBox={`0 0 ${box} ${box}`}
        style={{ inset: -outset, width: box, height: box }}
        fill="none"
        aria-hidden
      >
        <circle cx={center} cy={center} r={radius} stroke="currentColor" strokeWidth={stroke * 0.6} strokeOpacity={0.16} />
        <circle
          cx={center}
          cy={center}
          r={radius}
          stroke="currentColor"
          strokeWidth={stroke * 0.7}
          strokeOpacity={0.9}
          strokeLinecap="round"
          pathLength={100}
          strokeDasharray="24 76"
        />
      </svg>
    );
  }
  // Half a turn, clockwise from the top to the bottom, which it leads with: one
  // straight gradient then fades the tail evenly along it.
  const arc = `M${center} ${center - radius}A${radius} ${radius} 0 0 1 ${center} ${center + radius}`;
  return (
    <svg
      className="ade-lead-ring"
      data-lead-ring="generating"
      viewBox={`0 0 ${box} ${box}`}
      style={{ inset: -outset, width: box, height: box }}
      fill="none"
      aria-hidden
    >
      <defs>
        <linearGradient id={gradientId} gradientUnits="userSpaceOnUse" x1={center} y1={center - radius} x2={center} y2={center + radius}>
          <stop offset="0" stopColor="currentColor" stopOpacity={0} />
          <stop offset="1" stopColor="currentColor" stopOpacity={1} />
        </linearGradient>
      </defs>
      <circle cx={center} cy={center} r={radius} stroke="currentColor" strokeWidth={stroke * 0.6} strokeOpacity={0.12} />
      <path d={arc} stroke={`url(#${gradientId})`} strokeWidth={glow} strokeOpacity={0.28} strokeLinecap="round" />
      <path d={arc} stroke={`url(#${gradientId})`} strokeWidth={stroke} strokeLinecap="round" />
    </svg>
  );
});

/**
 * Interactive `open-bot-avatar` renderer for DAEX Leads.
 *
 * Performance invariants:
 * - At `size <= 24`: pure static SVG via `renderAvatarSvg` (zero rAF, zero WebGL).
 * - At `size > 24`: mounts live `mountAvatar` ONLY while onscreen, unparked
 *   (`[data-ade-surface-hidden]`), and document visible; destroys immediately when
 *   hidden/parked/unmounted so idle/parked surfaces pay zero CPU/GPU.
 * - `still` at `size > 24`: one painted frame per change of look or state, no loop.
 * - No state it shows has ribbons: they would redraw the fur on every frame.
 */
export const LeadAvatar = React.memo(function LeadAvatar({
  lead,
  avatar,
  seed,
  size,
  state = "idle",
  mood = "neutral",
  followPointer = true,
  still = false,
  generating: generatingProp,
  className,
  label = "",
}: LeadAvatarProps) {
  const effectiveAvatar = avatar ?? lead?.avatar ?? null;
  // Every session update brings the same shape as a new object, and a new object repaints.
  const spec = useStableIdentity(useMemo(() => {
    if (effectiveAvatar?.definition) return effectiveAvatar.definition;
    if (lead) return resolveLeadAvatarSpec(lead, seed);
    return fallbackLeadAvatarPreset(seed || "lead");
  }, [effectiveAvatar?.definition, lead, seed]), isStructurallyEqual);

  const color = normalizeLeadHexColor(effectiveAvatar?.color, DEFAULT_LEAD_AVATAR_COLOR);
  const eyeColor = effectiveAvatar?.eyeColor
    ? normalizeLeadHexColor(effectiveAvatar.eyeColor, DEFAULT_LEAD_AVATAR_EYE_COLOR)
    : DEFAULT_LEAD_AVATAR_EYE_COLOR;
  const materialKind = normalizeLeadAvatarMaterial(effectiveAvatar?.material);
  const generating = generatingProp ?? effectiveAvatar?.generating === true;
  const isStaticSize = size <= 24;
  const shownState = generating ? "idle" : state === "working" ? LEAD_WORKING_AVATAR_STATE : state;
  const shownMood = generating ? "neutral" : mood;

  const ring = generating ? "generating" : state === "working" ? "working" : null;

  const outerRef = useRef<HTMLDivElement | null>(null);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef<MountedAvatar | null>(null);
  const [liveAllowed, setLiveAllowed] = useState(false);
  const [resolvedMaterial, setResolvedMaterial] = useState<AvatarMaterial>(() =>
    materialKind === "flat" ? "flat" : (materialCache.get(materialKind) ?? "flat"),
  );

  // Resolve fluffy/glass material on demand only for live (>24px) avatars.
  useEffect(() => {
    if (isStaticSize || materialKind === "flat") {
      setResolvedMaterial("flat");
      return;
    }
    const cached = materialCache.get(materialKind);
    if (cached) {
      setResolvedMaterial(cached);
      return;
    }
    let cancelled = false;
    void loadMaterial(materialKind).then((mat) => {
      if (!cancelled) setResolvedMaterial(mat);
    });
    return () => {
      cancelled = true;
    };
  }, [isStaticSize, materialKind]);

  // Visibility + parked surface + tab visibility gate for live (>24px) avatars.
  useEffect(() => {
    if (isStaticSize) {
      setLiveAllowed(false);
      return;
    }
    const el = outerRef.current;
    if (!el) return;

    let intersecting = true;
    const recompute = () => {
      setLiveAllowed(intersecting && !isSurfaceParked(el));
    };

    let io: IntersectionObserver | null = null;
    if (typeof IntersectionObserver !== "undefined") {
      io = new IntersectionObserver(
        (entries) => {
          const entry = entries[0];
          intersecting = entry ? entry.isIntersecting : true;
          recompute();
        },
        { threshold: 0.01 },
      );
      io.observe(el);
    }

    const onVisibilityChange = () => recompute();
    document.addEventListener("visibilitychange", onVisibilityChange);

    // Watch ancestor `[data-ade-surface-hidden]` transitions on kept-alive tabs.
    let mo: MutationObserver | null = null;
    if (typeof MutationObserver !== "undefined") {
      mo = new MutationObserver(recompute);
      let cursor = el.parentElement;
      while (cursor && cursor !== document.body) {
        if (
          cursor.hasAttribute("data-ade-surface-hidden")
          || cursor.style.contentVisibility === "hidden"
          || cursor.style.contentVisibility === "visible"
        ) {
          mo.observe(cursor, { attributes: true, attributeFilter: ["data-ade-surface-hidden", "style"] });
        }
        cursor = cursor.parentElement;
      }
    }

    recompute();
    return () => {
      io?.disconnect();
      mo?.disconnect();
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [isStaticSize]);

  // Mount/update/destroy live `mountAvatar` while visible & unparked.
  useEffect(() => {
    const el = hostRef.current;
    if (isStaticSize || !liveAllowed || !el) {
      if (mountedRef.current) {
        mountedRef.current.destroy();
        mountedRef.current = null;
      }
      return;
    }

    const opts = {
      definition: spec,
      color,
      eyeColor,
      state: shownState,
      mood: shownMood,
      material: resolvedMaterial,
      followPointer: followPointer && !still,
      still,
      reducedMotion: "system" as const,
      label,
    };

    if (!mountedRef.current) {
      try {
        mountedRef.current = mountAvatar(el, opts);
      } catch {
        mountedRef.current = null;
      }
    } else {
      try {
        mountedRef.current.update(opts);
      } catch {
        mountedRef.current.destroy();
        mountedRef.current = null;
        try {
          mountedRef.current = mountAvatar(el, opts);
        } catch {
          mountedRef.current = null;
        }
      }
    }
  }, [color, eyeColor, followPointer, isStaticSize, label, liveAllowed, resolvedMaterial, shownMood, shownState, spec, still]);

  // Cleanup on unmount.
  useEffect(() => () => {
    if (mountedRef.current) {
      mountedRef.current.destroy();
      mountedRef.current = null;
    }
  }, []);

  // Cheap static SVG for <=24px OR while a >24px avatar is offscreen/parked.
  const staticSvg = useMemo(() => {
    if (!isStaticSize && liveAllowed) return null;
    try {
      return renderAvatarSvg(spec, {
        color,
        eyeColor,
        state: shownState,
        mood: shownMood,
        size,
        reducedMotion: true,
      });
    } catch {
      return null;
    }
  }, [color, eyeColor, isStaticSize, liveAllowed, shownMood, shownState, size, spec]);

  return (
    <div
      ref={outerRef}
      className={cn("ade-lead-avatar-host", className)}
      style={{ width: size, height: size, "--ade-lead-color": color } as React.CSSProperties}
      data-lead-avatar-state={generating ? "generating" : state}
      aria-hidden={label === "" ? true : undefined}
    >
      {isStaticSize || !liveAllowed ? (
        <div
          className="ade-lead-avatar-static-svg"
          dangerouslySetInnerHTML={staticSvg ? { __html: staticSvg } : undefined}
        />
      ) : null}
      {!isStaticSize ? (
        <div
          ref={hostRef}
          className={cn("h-full w-full", !liveAllowed && "hidden", generating && "ade-lead-generating-body")}
        />
      ) : null}
      {/* Gone while hidden or parked, like the live avatar: a turning layer costs the GPU too. */}
      {ring && liveAllowed ? <LeadAvatarRing kind={ring} size={size} /> : null}
    </div>
  );
});
