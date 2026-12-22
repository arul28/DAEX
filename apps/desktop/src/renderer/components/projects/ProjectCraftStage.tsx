import { useEffect, useId, useRef, useState } from "react";
import {
  ArrowRight,
  ArrowsLeftRight,
  Check,
  GithubLogo,
  GlobeHemisphereWest,
  LockSimple,
  X,
} from "@phosphor-icons/react";
import { AdeWordmark } from "../ui/AdeWordmark";

export type CraftStageDestination = "github" | "sync" | "local";
export type CraftStageStatus = "idle" | "publishing" | "success" | "error";

const OWNER_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/;

function truncateCaption(raw: string, fallback: string, maxChars = 20): string {
  const value = raw.trim();
  if (!value) return fallback;
  if (value.length <= maxChars) return value;
  return `${value.slice(0, maxChars - 1)}...`;
}

function StageOwnerAvatar({ login }: { login: string }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [login]);
  if (!login || failed || !OWNER_PATTERN.test(login)) {
    return <GithubLogo size={14} weight="fill" aria-hidden />;
  }
  return (
    <img
      src={`https://avatars.githubusercontent.com/${encodeURIComponent(login)}?size=40`}
      alt=""
      width={16}
      height={16}
      className="ade-craft-mini-avatar"
      onError={() => setFailed(true)}
    />
  );
}

/**
 * Sculpted frosted-glass folder miniature (no nested backdrop-filter; depth is
 * built with layered theme gradients and a 1px specular rim). Sheets lift 4px
 * when the surrounding card or tile is hovered.
 */
export function CraftFolderMiniature({ size = "md" }: { size?: "md" | "lg" }) {
  const uid = useId().replace(/:/g, "");
  const backGrad = `ade-fld-back-${uid}`;
  const frontGrad = `ade-fld-front-${uid}`;
  const rimGrad = `ade-fld-rim-${uid}`;
  const dims = size === "lg" ? 72 : 52;

  return (
    <span className="ade-craft-mini ade-craft-folder" data-size={size} aria-hidden="true">
      <svg
        width={dims}
        height={Math.round(dims * 0.86)}
        viewBox="0 0 76 66"
        fill="none"
        className="ade-craft-folder-svg"
      >
        <defs>
          <linearGradient id={backGrad} x1="8" y1="4" x2="68" y2="54" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="var(--sky-dusk)" stopOpacity="0.82" />
            <stop offset="100%" stopColor="var(--color-accent)" stopOpacity="0.46" />
          </linearGradient>
          <linearGradient id={frontGrad} x1="38" y1="16" x2="38" y2="62" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="var(--craft-raised)" stopOpacity="0.62" />
            <stop offset="52%" stopColor="var(--color-popup-bg)" stopOpacity="0.86" />
            <stop offset="100%" stopColor="var(--color-bg)" stopOpacity="0.94" />
          </linearGradient>
          <linearGradient id={rimGrad} x1="6" y1="14" x2="68" y2="62" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="var(--craft-specular)" stopOpacity="1" />
            <stop offset="40%" stopColor="var(--color-fg)" stopOpacity="0.26" />
            <stop offset="100%" stopColor="var(--color-fg)" stopOpacity="0.1" />
          </linearGradient>
          <radialGradient id={`${uid}-floor`} cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="var(--color-accent)" stopOpacity="0.34" />
            <stop offset="100%" stopColor="var(--color-accent)" stopOpacity="0" />
          </radialGradient>
        </defs>

        {/* Subtle floor glow beneath the folder */}
        <ellipse cx="38" cy="61" rx="28" ry="5" fill={`url(#${uid}-floor)`} />

        {/* Back wall */}
        <rect
          x="6"
          y="7"
          width="64"
          height="51"
          rx="10"
          fill={`url(#${backGrad})`}
          stroke="var(--craft-specular)"
          strokeOpacity="0.7"
          strokeWidth="1"
        />

        {/* Peeking paper sheets: lift 4px on hover via CSS transform */}
        <g className="ade-craft-folder-sheets">
          <rect
            x="16"
            y="5"
            width="44"
            height="34"
            rx="5.5"
            transform="rotate(-3 38 22)"
            fill="color-mix(in oklab, var(--sky-gold) 56%, var(--craft-raised))"
            stroke="var(--craft-specular)"
            strokeWidth="0.9"
          />
          <rect
            x="14"
            y="9"
            width="48"
            height="34"
            rx="5.5"
            transform="rotate(1.8 38 26)"
            fill="color-mix(in oklab, var(--sky-rose) 52%, var(--craft-raised))"
            stroke="var(--craft-specular)"
            strokeWidth="0.9"
          />
          <rect
            x="22"
            y="14"
            width="22"
            height="2.5"
            rx="1.25"
            fill="var(--color-fg)"
            fillOpacity="0.3"
          />
          <rect
            x="22"
            y="19"
            width="14"
            height="2.5"
            rx="1.25"
            fill="var(--color-fg)"
            fillOpacity="0.18"
          />
        </g>

        {/* Frosted front flap with tab notch and 1px specular rim */}
        <path
          d="M9 18 H29 C33.5 18 35.5 24 40.5 24 H67 Q72 24 71.5 29 L69.5 55 Q69 61 63 61 H13 Q7 61 6.5 55 L4.5 23 Q4.2 18 9 18 Z"
          fill={`url(#${frontGrad})`}
          stroke={`url(#${rimGrad})`}
          strokeWidth="1.25"
        />
        {/* Subtle embossed top highlight inside flap */}
        <path
          d="M11 19.4 H28.5 C32.5 19.4 34.5 25.4 40 25.4 H66"
          stroke="var(--craft-specular)"
          strokeWidth="1.1"
          strokeLinecap="round"
          opacity="0.95"
        />
        {/* Quiet lower groove line */}
        <rect
          x="26"
          y="46"
          width="24"
          height="2.4"
          rx="1.2"
          fill="var(--color-fg)"
          fillOpacity="0.22"
        />
      </svg>
    </span>
  );
}

/**
 * Stacked dark/light repository card miniature: two peeking card edges behind
 * the front face, owner avatar or GitHub mark, two abstract code lines, and a
 * visibility pill.
 */
export function CraftGitHubMiniature({
  size = "md",
  isPrivate = true,
  ownerLogin,
}: {
  size?: "md" | "lg";
  isPrivate?: boolean;
  ownerLogin?: string | null;
}) {
  const login = ownerLogin?.trim() ?? "";
  return (
    <span className="ade-craft-mini ade-craft-gh" data-size={size} aria-hidden="true">
      <span className="ade-craft-stack-back ade-craft-stack-back-2" />
      <span className="ade-craft-stack-back ade-craft-stack-back-1" />
      <span className="ade-craft-gh-front">
        <span className="ade-craft-gh-top">
          <span className="ade-craft-gh-mark">
            {size === "md" && login
              ? <StageOwnerAvatar login={login} />
              : <GithubLogo size={size === "lg" ? 18 : 14} weight="fill" />}
          </span>
          <span className="ade-craft-gh-pill" data-private={isPrivate}>
            {isPrivate ? <LockSimple size={9} weight="bold" /> : <GlobeHemisphereWest size={9} weight="bold" />}
            {size === "lg" ? "Git" : null}
          </span>
        </span>
        <span className="ade-craft-gh-lines">
          <span className="ade-craft-gh-line ade-craft-gh-line-a" />
          <span className="ade-craft-gh-line ade-craft-gh-line-b" />
        </span>
      </span>
    </span>
  );
}

/** Stacked private-sync card miniature for DAEX multi-device starter projects. */
export function CraftSyncMiniature() {
  return (
    <span className="ade-craft-mini ade-craft-sync" data-size="md" aria-hidden="true">
      <span className="ade-craft-stack-back ade-craft-stack-back-1" />
      <span className="ade-craft-sync-front">
        <AdeWordmark width={20} alt="" />
        <span className="ade-craft-sync-dot" />
      </span>
    </span>
  );
}

/** Crisp local-computer tile miniature. */
export function CraftLocalMiniature() {
  return (
    <span className="ade-craft-mini ade-craft-local" data-size="md" aria-hidden="true">
      <span className="ade-craft-laptop-screen">
        <span className="ade-craft-laptop-bar" />
        <span className="ade-craft-laptop-line" />
        <span className="ade-craft-laptop-dot" />
      </span>
      <span className="ade-craft-laptop-base" />
    </span>
  );
}

export type ProjectCraftStageProps = {
  mode: "create" | "publish";
  destination: CraftStageDestination;
  projectName: string;
  ownerLogin?: string | null;
  repoSlug?: string | null;
  isPrivate?: boolean;
  folderLabel?: string | null;
  status?: CraftStageStatus;
};

/**
 * Recessed destination bridge showing where a new or published project goes:
 * sculpted folder on the left, curved Bezier connector and state orb in the
 * middle, and the live destination miniature on the right.
 *
 * Motion answers an action and stops: switching destination triggers one 600ms
 * light pulse; active publishing is the one permitted loop; reduced motion
 * renders the final state immediately.
 */
export function ProjectCraftStage({
  mode,
  destination,
  projectName,
  ownerLogin,
  repoSlug,
  isPrivate = true,
  folderLabel,
  status = "idle",
}: ProjectCraftStageProps) {
  const uid = useId().replace(/:/g, "");
  const gradId = `ade-stage-grad-${uid}`;
  const prevDestRef = useRef<CraftStageDestination>(destination);
  const [pulseKey, setPulseKey] = useState(0);

  useEffect(() => {
    if (prevDestRef.current === destination) return;
    prevDestRef.current = destination;
    if (destination !== "local") {
      setPulseKey((current) => current + 1);
    }
  }, [destination]);

  const owner = ownerLogin?.trim() || "";
  const slug = repoSlug?.trim() || projectName.trim() || "project";
  const leftCaption = truncateCaption(projectName, mode === "publish" ? "Starter folder" : "New project", 16);
  const rightCaption = destination === "github"
    ? truncateCaption(owner ? `${owner}/${slug}` : slug, "GitHub", 22)
    : destination === "sync"
      ? "All your devices"
      : truncateCaption(folderLabel || "~/Projects", "This computer", 20);

  const summary = mode === "publish"
    ? status === "success"
      ? `Published ${leftCaption} to ${rightCaption} on GitHub`
      : status === "publishing"
        ? `Publishing ${leftCaption} to ${rightCaption} on GitHub`
        : status === "error"
          ? `Could not publish ${leftCaption} to GitHub`
          : `Ready to publish ${leftCaption} to ${rightCaption} on GitHub`
    : destination === "github"
      ? `New project saves to GitHub as ${isPrivate ? "private" : "public"} repository ${rightCaption}`
      : destination === "sync"
        ? "New project saves to private sync across your devices"
        : `New project stays on this computer in ${rightCaption}`;

  const orbIcon = status === "success"
    ? <Check size={12} weight="bold" />
    : status === "error"
      ? <X size={12} weight="bold" />
      : destination === "sync"
        ? <ArrowsLeftRight size={12} weight="bold" />
        : destination === "local"
          ? <Check size={12} weight="bold" />
          : <ArrowRight size={12} weight="bold" />;

  const dashed = destination === "local";
  const showOneShotPulse = mode === "create" && !dashed && pulseKey > 0;
  const showPublishingLoop = mode === "publish" && status === "publishing";

  return (
    <div
      className="ade-craft-stage"
      data-mode={mode}
      data-destination={destination}
      data-status={status}
      role="img"
      aria-label={summary}
    >
      <div className="ade-craft-node" aria-hidden="true">
        <CraftFolderMiniature size="md" />
        <span className="ade-craft-caption">{leftCaption}</span>
      </div>

      <div className="ade-craft-bridge" aria-hidden="true">
        <svg viewBox="0 0 144 44" fill="none" className="ade-craft-bridge-svg">
          <defs>
            <linearGradient id={gradId} x1="4" y1="22" x2="140" y2="22" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="var(--sky-dusk)" />
              <stop offset="100%" stopColor="var(--color-accent)" />
            </linearGradient>
          </defs>

          {/* Subtle companion guide curves (Auto-sync style) */}
          {!dashed ? (
            <>
              <path
                d="M4 11 C42 11, 52 22, 72 22 C92 22, 102 11, 140 11"
                className="ade-craft-guide"
              />
              <path
                d="M4 33 C42 33, 52 22, 72 22 C92 22, 102 33, 140 33"
                className="ade-craft-guide"
              />
            </>
          ) : null}

          {/* Main connector path */}
          <path
            d={dashed ? "M26 22 H118" : status === "error" ? "M4 22 H72" : "M4 22 H140"}
            className="ade-craft-path"
            data-dashed={dashed || undefined}
            stroke={
              status === "success"
                ? "var(--kit-ok)"
                : status === "error"
                  ? "var(--kit-crit)"
                  : `url(#${gradId})`
            }
          />

          {/* One-shot 600ms light pulse on destination change, or active publish loop */}
          {showOneShotPulse ? (
            <path
              key={pulseKey}
              d="M4 22 H140"
              className="ade-craft-pulse ade-craft-pulse-once"
              pathLength={100}
            />
          ) : null}
          {showPublishingLoop ? (
            <path
              d="M4 22 H140"
              className="ade-craft-pulse ade-craft-pulse-loop"
              pathLength={100}
            />
          ) : null}
        </svg>

        <span className="ade-craft-orb" data-status={status}>
          {orbIcon}
        </span>
      </div>

      <div className="ade-craft-node" aria-hidden="true">
        <div className="ade-craft-dest-stack">
          <div className="ade-craft-dest-face" data-active={destination === "github"}>
            <CraftGitHubMiniature size="md" isPrivate={isPrivate} ownerLogin={owner} />
          </div>
          <div className="ade-craft-dest-face" data-active={destination === "sync"}>
            <CraftSyncMiniature />
          </div>
          <div className="ade-craft-dest-face" data-active={destination === "local"}>
            <CraftLocalMiniature />
          </div>
        </div>
        <span className="ade-craft-caption" data-mono={destination !== "sync" || undefined}>
          {rightCaption}
        </span>
      </div>
    </div>
  );
}
