import React from "react";
import { AnimatePresence, motion, useReducedMotion, useSpring, useTransform } from "motion/react";
import {
  CaretDown,
  CircleNotch,
  Heart,
  Pause,
  Play,
  Queue,
  Repeat,
  RepeatOnce,
  Shuffle,
  SkipBack,
  SkipForward,
  SpeakerHigh,
  SpeakerLow,
  SpeakerX,
} from "@phosphor-icons/react";

import { musicArtworkUrl, type MusicAppState, type MusicArtwork, type MusicRepeatMode } from "../../../shared/types/music";
import { Button } from "../ui/Button";
import { cn } from "../ui/cn";
import { BlurredArt } from "./BlurredArt";
import { ArtistName } from "./musicArtistLink";
import { MusicArt } from "./musicParts";
import { MusicProviderBadge } from "./musicProvider";
import { formatMusicTime, musicActions, useMusicLike, useMusicPosition, useMusicState } from "./musicStore";

/**
 * The player's shared parts, in one visual language across the Music tab's
 * focal card, its bottom bar and the top-bar mini player: a thin spring-filled
 * scrubber, a pill of round ghost buttons that grow on hover and press, and the
 * song's own artwork as a blurred tint behind it.
 *
 * Position ticks re-render only `MusicSeek` (and the tab's progress line), never a
 * whole card. Motion follows ADE's Reduce motion setting and the OS one.
 */

/** Reduce motion: the OS preference or ADE's own (`html[data-motion="reduced"]`). */
export function useMusicReducedMotion(): boolean {
  const os = useReducedMotion();
  return Boolean(os) || (typeof document !== "undefined" && document.documentElement.dataset.motion === "reduced");
}

const MotionButton = motion.create(Button);

type IconButtonProps = {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  /** A toggle that is on (shuffle, repeat, like): tinted and pressed. */
  on?: boolean;
  size?: "sm" | "md" | "lg";
  className?: string;
  children: React.ReactNode;
  testId?: string;
};

const ICON_BUTTON_SIZE = { sm: "h-6 w-6", md: "h-8 w-8", lg: "h-9 w-9" } as const;

/** A round ghost icon button that grows on hover and shrinks on press. */
export function PlayerIconButton({ label, onClick, disabled, on, size = "md", className, children, testId }: IconButtonProps) {
  const reduced = useMusicReducedMotion();
  return (
    <MotionButton
      type="button"
      variant="ghost"
      casing="sentence"
      className={cn(
        "ade-music-ibtn shrink-0 rounded-full p-0",
        ICON_BUTTON_SIZE[size],
        on && "is-on",
        className,
      )}
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      title={label}
      aria-pressed={on === undefined ? undefined : on}
      data-testid={testId}
      whileHover={reduced || disabled ? undefined : { scale: 1.1 }}
      whileTap={reduced || disabled ? undefined : { scale: 0.9 }}
      transition={{ type: "spring", stiffness: 500, damping: 28 }}
    >
      {children}
    </MotionButton>
  );
}

/* ---------- Slider ---------- */

type SliderProps = {
  /** 0..1 */
  value: number;
  /** While the pointer drags or a key steps. */
  onInput: (value: number) => void;
  /** On release (pointer up, key up). */
  onCommit: (value: number) => void;
  /** The system took the pointer away: back to the real value. */
  onCancel: () => void;
  disabled?: boolean;
  label: string;
  /** Screen-reader text for the value, e.g. "1:02 of 3:45". */
  valueText?: string;
  /** Keyboard step as a fraction of the track. */
  step?: number;
  className?: string;
  testId?: string;
};

/**
 * A thin track filled to `value` with a spring. Click or drag anywhere on it
 * (the pointer is captured, so a drag can leave the track); arrows, Page keys,
 * Home and End step it. The fill and the thumb move by transform only.
 */
export function MusicSlider({ value, onInput, onCommit, onCancel, disabled, label, valueText, step = 0.02, className, testId }: SliderProps) {
  const reduced = useMusicReducedMotion();
  const trackRef = React.useRef<HTMLDivElement>(null);
  const dragging = React.useRef(false);
  const [active, setActive] = React.useState(false);
  const clamped = Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
  const spring = useSpring(clamped, { stiffness: 300, damping: 30, mass: 0.6 });
  React.useEffect(() => {
    // Playback creeps forward a hair per tick: step it, so a playing track costs
    // one paint per tick instead of a spring running every frame. A real jump
    // (a seek, a new song, a skip) springs.
    const small = Math.abs(clamped - spring.get()) < 0.02;
    if (reduced || dragging.current || small) spring.jump(clamped);
    else spring.set(clamped);
  }, [clamped, reduced, spring]);
  const thumbX = useTransform(spring, (v) => `${v * 100}%`);

  const fractionAt = (clientX: number) => {
    const rect = trackRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return clamped;
    return Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
  };

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (disabled || event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    event.currentTarget.focus({ preventScroll: true });
    dragging.current = true;
    setActive(true);
    const next = fractionAt(event.clientX);
    spring.jump(next);
    onInput(next);
  };
  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!dragging.current) return;
    const next = fractionAt(event.clientX);
    spring.jump(next);
    onInput(next);
  };
  const finish = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!dragging.current) return;
    dragging.current = false;
    setActive(false);
    onCommit(fractionAt(event.clientX));
  };
  const cancel = () => {
    if (!dragging.current) return;
    dragging.current = false;
    setActive(false);
    onCancel();
  };

  const stepped = React.useRef<number | null>(null);
  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (disabled || event.metaKey || event.ctrlKey || event.altKey) return;
    const base = stepped.current ?? clamped;
    let next: number | null = null;
    if (event.key === "ArrowRight" || event.key === "ArrowUp") next = base + step;
    else if (event.key === "ArrowLeft" || event.key === "ArrowDown") next = base - step;
    else if (event.key === "PageUp") next = base + step * 5;
    else if (event.key === "PageDown") next = base - step * 5;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = 1;
    if (next === null) return;
    event.preventDefault();
    next = Math.min(1, Math.max(0, next));
    stepped.current = next;
    onInput(next);
  };
  const commitStep = () => {
    if (stepped.current === null) return;
    const next = stepped.current;
    stepped.current = null;
    onCommit(next);
  };

  return (
    <div
      ref={trackRef}
      role="slider"
      tabIndex={disabled ? -1 : 0}
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(clamped * 100)}
      aria-valuetext={valueText}
      aria-disabled={disabled || undefined}
      className={cn("ade-music-slider", active && "is-active", disabled && "is-disabled", className)}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={finish}
      onPointerCancel={cancel}
      onKeyDown={onKeyDown}
      onKeyUp={commitStep}
      // The key can come up in another window: leaving the slider ends the step too.
      onBlur={commitStep}
      data-testid={testId}
    >
      <span className="ade-music-slider-track">
        <motion.span className="ade-music-slider-fill" style={{ scaleX: spring }} />
      </span>
      <motion.span className="ade-music-slider-thumb-rail" style={{ x: thumbX }}>
        <span className="ade-music-slider-thumb" />
      </motion.span>
    </div>
  );
}

/* ---------- Seek ---------- */

/** Longer than the main process gathers changes before it sends them (30 ms). */
const SEEK_SETTLE_MS = 90;

/** Where the song is and how to move it: the place under a dragging pointer counts until the player has taken it. */
export function useMusicSeek(live = true) {
  const position = useMusicPosition(500, live);
  const duration = useMusicState((s) => s?.playback.duration ?? 0);
  const can = useMusicCan("seek");
  const [scrub, setScrubState] = React.useState<number | null>(null);
  const scrubSeq = React.useRef(0);
  const setScrub = (value: number | null) => {
    scrubSeq.current += 1;
    setScrubState(value);
  };
  return {
    shown: scrub ?? position,
    duration,
    can: can && duration > 0,
    onInput: (fraction: number) => setScrub(fraction * duration),
    onCommit: (fraction: number) => {
      const seconds = fraction * duration;
      setScrub(seconds);
      const seq = scrubSeq.current;
      // The new position arrives just after the reply; until then the old one would flash.
      void musicActions.seek(seconds).finally(() => window.setTimeout(() => {
        if (seq === scrubSeq.current) setScrub(null);
      }, SEEK_SETTLE_MS));
    },
    onCancel: () => setScrub(null),
  };
}

/**
 * The scrubber and its times. The only part of a player that re-renders on the
 * position tick. `layout="stacked"` puts the times under the track (the card);
 * `"inline"` puts them on either side (the bar).
 */
export function MusicSeek({ layout = "stacked", disabled = false }: { layout?: "stacked" | "inline"; disabled?: boolean }) {
  const { shown, duration, can, onInput, onCommit, onCancel } = useMusicSeek();
  const slider = (
    <MusicSlider
      value={duration > 0 ? shown / duration : 0}
      onInput={onInput}
      onCommit={onCommit}
      onCancel={onCancel}
      disabled={disabled || !can}
      label="Seek"
      valueText={`${formatMusicTime(shown)} of ${formatMusicTime(duration)}`}
      step={duration > 0 ? Math.min(0.1, 5 / duration) : 0.02}
      testId="music-seek"
    />
  );
  const elapsed = <span className="kit-num">{formatMusicTime(shown)}</span>;
  const remaining = <span className="kit-num">{duration > 0 ? `-${formatMusicTime(Math.max(0, duration - shown))}` : "0:00"}</span>;
  if (layout === "inline") {
    return (
      <div className="ade-music-seek is-inline">
        {elapsed}
        {slider}
        {remaining}
      </div>
    );
  }
  return (
    <div className="ade-music-seek">
      {slider}
      <div className="ade-music-seek-times">
        {elapsed}
        {remaining}
      </div>
    </div>
  );
}

/* ---------- Transport ---------- */

/** What the player can do right now. DAEX's own can do everything; the Spotify app says so itself. */
export function useMusicCan(what: keyof MusicAppState["can"]): boolean {
  return useMusicState((s) => s?.app?.can[what] ?? true);
}

/** The next step of the Repeat button: off, all, one. */
export function useNextRepeat(): MusicRepeatMode {
  const repeat = useMusicState((s) => s?.playback.repeat ?? 0);
  const one = useMusicCan("repeatOne");
  return repeat === 0 ? 2 : repeat === 2 && one ? 1 : 0;
}

/** Shuffle, back, play/pause, forward, repeat, in a soft pill. */
export function MusicTransport({ size = "md", disabled = false }: { size?: "md" | "lg"; disabled?: boolean }) {
  const reduced = useMusicReducedMotion();
  const isPlaying = useMusicState((s) => Boolean(s?.playback.isPlaying));
  const shuffle = useMusicState((s) => Boolean(s?.playback.shuffle));
  const repeat = useMusicState((s) => s?.playback.repeat ?? 0);
  const nextRepeat = useNextRepeat();
  const can = { next: useMusicCan("next"), previous: useMusicCan("previous"), shuffle: useMusicCan("shuffle"), repeat: useMusicCan("repeat") };
  const busy = useMusicState(
    (s) => s?.host.status === "starting" || s?.playback.state === "loading" || s?.playback.state === "waiting",
  );
  const glyph = size === "lg" ? 20 : 17;
  return (
    <div className={cn("ade-music-transport", size === "lg" && "is-lg")}>
      <PlayerIconButton
        label={shuffle ? "Shuffle on" : "Shuffle"}
        on={shuffle}
        disabled={disabled || !can.shuffle}
        onClick={() => void musicActions.setShuffle(!shuffle)}
      >
        <Shuffle size={glyph - 2} weight={shuffle ? "bold" : "regular"} />
      </PlayerIconButton>
      <PlayerIconButton label="Previous" disabled={disabled || !can.previous} onClick={() => void musicActions.previous()}>
        <SkipBack size={glyph} weight="fill" />
      </PlayerIconButton>
      <MotionButton
        type="button"
        variant="ghost"
        casing="sentence"
        className={cn("ade-music-play rounded-full p-0", size === "lg" ? "h-12 w-12" : "h-9 w-9")}
        onClick={() => void musicActions.toggle()}
        disabled={disabled}
        aria-label={isPlaying ? "Pause" : "Play"}
        title={isPlaying ? "Pause" : "Play"}
        data-testid="music-play-toggle"
        whileHover={reduced || disabled ? undefined : { scale: 1.08 }}
        whileTap={reduced || disabled ? undefined : { scale: 0.9 }}
        transition={{ type: "spring", stiffness: 500, damping: 28 }}
      >
        {busy ? (
          <CircleNotch size={glyph} className="animate-spin" />
        ) : isPlaying ? (
          <Pause size={glyph + 2} weight="fill" />
        ) : (
          <Play size={glyph + 2} weight="fill" className="translate-x-[1px]" />
        )}
      </MotionButton>
      <PlayerIconButton label="Next" disabled={disabled || !can.next} onClick={() => void musicActions.next()}>
        <SkipForward size={glyph} weight="fill" />
      </PlayerIconButton>
      <PlayerIconButton
        label={repeat === 1 ? "Repeat one" : repeat === 2 ? "Repeat all" : "Repeat"}
        on={repeat !== 0}
        disabled={disabled || !can.repeat}
        onClick={() => void musicActions.setRepeat(nextRepeat)}
      >
        {repeat === 1 ? <RepeatOnce size={glyph - 2} weight="bold" /> : <Repeat size={glyph - 2} weight={repeat ? "bold" : "regular"} />}
      </PlayerIconButton>
    </div>
  );
}

/* ---------- Volume and like ---------- */

export function MusicVolume({ className }: { className?: string }) {
  const volume = useMusicState((s) => s?.playback.volume ?? 1);
  const can = useMusicCan("volume");
  // On a Mac each step for Spotify is a script of its own: one, when the drag ends.
  const live = useMusicState((s) => s?.provider !== "spotify");
  const lastSent = React.useRef<number | null>(null);
  const [draft, setDraft] = React.useState<number | null>(null);
  const shown = draft ?? volume;
  const lastAudible = React.useRef(volume > 0 ? volume : 0.6);
  if (volume > 0) lastAudible.current = volume;
  const Icon = shown === 0 ? SpeakerX : shown < 0.5 ? SpeakerLow : SpeakerHigh;
  if (!can) return null;
  return (
    <div className={cn("ade-music-volume", className)}>
      <PlayerIconButton
        size="sm"
        label={volume > 0 ? "Mute" : "Unmute"}
        onClick={() => void musicActions.setVolume(volume > 0 ? 0 : lastAudible.current)}
      >
        <Icon size={15} />
      </PlayerIconButton>
      <MusicSlider
        value={shown}
        onInput={(v) => {
          setDraft(v);
          // A pointer moves many times within one percent; the player hears each percent once.
          const percent = Math.round(v * 100);
          if (!live || percent === lastSent.current) return;
          lastSent.current = percent;
          void musicActions.setVolume(v);
        }}
        onCommit={(v) => {
          lastSent.current = null;
          void musicActions.setVolume(v).finally(() => setDraft(null));
        }}
        onCancel={() => {
          lastSent.current = null;
          setDraft(null);
        }}
        label="Volume"
        valueText={`${Math.round(shown * 100)}%`}
        step={0.05}
        testId="music-volume"
      />
    </div>
  );
}

export function MusicLikeButton({ size = "md" }: { size?: "sm" | "md" }) {
  const { liked, canLike, toggle } = useMusicLike();
  if (!canLike) return null;
  return (
    <PlayerIconButton size={size} label={liked ? "Remove love" : "Love"} on={liked === true} onClick={toggle} className="ade-music-like">
      <Heart size={size === "sm" ? 15 : 17} weight={liked ? "fill" : "regular"} />
    </PlayerIconButton>
  );
}

/* ---------- Artwork backdrop ---------- */

/** The blur as a share of the picture: the card is narrow, so it needs more of it. */
const BACKDROP_BLUR = { card: 0.085, bar: 0.04, hero: 0.035 };

/**
 * The song's artwork, tiny and blurred, as a tint behind a player. It sits on a
 * plane that never scrolls. Cross-fades when the song changes.
 */
export function MusicArtBackdrop({ artwork, in: place }: { artwork: MusicArtwork | null | undefined; in: keyof typeof BACKDROP_BLUR }) {
  const reduced = useMusicReducedMotion();
  const url = musicArtworkUrl(artwork, 96);
  const tint = artwork?.bgColor ? `#${artwork.bgColor}` : undefined;
  return (
    <div className={`ade-music-backdrop is-${place}`} aria-hidden style={tint ? ({ "--music-tint": tint } as React.CSSProperties) : undefined}>
      <AnimatePresence initial={false}>
        {url ? (
          <motion.div key={url} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: reduced ? 0 : 0.6 }}>
            <BlurredArt src={url} blur={BACKDROP_BLUR[place]} />
          </motion.div>
        ) : null}
      </AnimatePresence>
    </div>
  );
}

/* ---------- The focal card ---------- */

/**
 * The Music tab's Now Playing card: big artwork that settles back while paused,
 * title and artist, the scrubber, the transport pill, volume, Up Next. The
 * Spotify app shares no queue, and its card has nowhere to fold away to.
 */
export function MusicPlayerCard({ queue, onCollapse }: { queue?: { open: boolean; onToggle: () => void }; onCollapse?: () => void }) {
  const reduced = useMusicReducedMotion();
  const nowPlaying = useMusicState((s) => s?.playback.nowPlaying ?? null);
  const isPlaying = useMusicState((s) => Boolean(s?.playback.isPlaying));
  const suspended = useMusicState((s) => s?.host.status === "suspended");
  if (!nowPlaying) return null;
  return (
    <motion.aside
      className="ade-music-player ade-chat-scene-plane"
      aria-label="Now playing"
      data-testid="music-player-card"
      initial={reduced ? false : { opacity: 0, filter: "blur(10px)" }}
      // A finished blur(0px) still costs a pass over the card in every frame.
      animate={{ opacity: 1, filter: "blur(0px)", transitionEnd: { filter: "none" } }}
      transition={{ type: "spring", duration: 0.45, bounce: 0.1, delay: 0.05 }}
    >
      <MusicArtBackdrop artwork={nowPlaying.artwork} in="card" />
      <div className="ade-music-player-inner">
        <header className="ade-music-player-head">
          <span className="text-[11px] font-medium text-muted-fg">{suspended ? "Paused · resumes here" : "Now playing"}</span>
          {onCollapse ? (
            <PlayerIconButton size="sm" label="Hide player" onClick={onCollapse} className="ml-auto">
              <CaretDown size={14} weight="bold" />
            </PlayerIconButton>
          ) : null}
        </header>

        <div className="ade-music-player-art-wrap">
          <AnimatePresence mode="popLayout" initial={false}>
            <motion.div
              key={nowPlaying.id}
              className="ade-music-player-art"
              initial={reduced ? false : { opacity: 0, scale: 0.92 }}
              animate={{ opacity: 1, scale: isPlaying || reduced ? 1 : 0.9 }}
              exit={reduced ? undefined : { opacity: 0, scale: 0.96 }}
              transition={{ type: "spring", stiffness: 260, damping: 26 }}
            >
              <MusicArt artwork={nowPlaying.artwork} size={360} eager className="ade-music-player-img" />
            </motion.div>
          </AnimatePresence>
        </div>

        <div className="ade-music-player-titles">
          <div className="min-w-0 flex-1">
            <div className="ade-music-player-title" title={nowPlaying.title}>
              {nowPlaying.title}
            </div>
            <ArtistName item={nowPlaying} name={nowPlaying.artist} className="ade-music-player-artist" />
            {nowPlaying.album ? (
              <div className="ade-music-player-album" title={nowPlaying.album}>
                {nowPlaying.album}
              </div>
            ) : null}
          </div>
          <MusicLikeButton />
        </div>

        <MusicSeek />

        <div className="ade-music-player-controls">
          <MusicTransport size="lg" />
        </div>

        <div className="ade-music-player-foot">
          <MusicVolume className="flex-1" />
          {queue ? (
            <PlayerIconButton size="sm" label="Up Next" on={queue.open} onClick={queue.onToggle}>
              <Queue size={15} />
            </PlayerIconButton>
          ) : null}
        </div>
        <div className="ade-music-player-mark">
          <MusicProviderBadge height={24} />
        </div>
      </div>
    </motion.aside>
  );
}
