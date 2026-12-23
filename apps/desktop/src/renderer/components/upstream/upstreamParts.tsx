import { useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { CaretLeft, GitMerge, GitPullRequest } from "@phosphor-icons/react";
import type { CloudUpstreamProject, CloudUpstreamTaken } from "../../../../../account-directory/src/cloud/contract";
import { BRAND } from "../../../shared/brand";
import { SceneFrost } from "../../scene/SceneFrost";
import type { BotAvatarLook } from "../bots/avatar/BotAvatar";
import { cn } from "../ui/cn";

/** The river's otter speaks for the person's agents here, on the start page and beside the chats. No scout can have this face. */
export const UPSTREAM_OTTER: BotAvatarLook = { animal: "otter", color: "orange", skin: "natural" };

/** The few pieces Upstream has of its own. Lists, issues, chats and pickers are DAEX's. */

/** A kit card on the scene. The frost is the picture itself, so a tall card adds no live blur. */
export function UpstreamCard({ className, label, children }: { className?: string; label: string; children: ReactNode }) {
  return (
    <section className={cn("kit-card up-card", className)} aria-label={label}>
      <SceneFrost />
      {children}
    </section>
  );
}

/** A project's GitHub picture, or its first letter while there is none. */
export function UpstreamProjectAvatar({ project, size }: { project: CloudUpstreamProject; size: number }) {
  const [failed, setFailed] = useState<string | null>(null);
  const url = project.owner.avatarUrl;
  const src = url && failed !== url ? `${url}${url.includes("?") ? "&" : "?"}s=${size * 2}` : null;
  return (
    <span className="up-avatar" style={{ width: size, height: size }} aria-hidden>
      {src
        ? <img src={src} alt="" width={size} height={size} loading="lazy" draggable={false} onError={() => setFailed(url)} />
        : <span style={{ fontSize: Math.round(size * 0.5) }}>{project.name.charAt(0).toUpperCase()}</span>}
    </span>
  );
}

export function UpstreamBack({ to }: { to: string }) {
  return (
    <Link to={to} className="up-back">
      <CaretLeft size={12} weight="bold" aria-hidden />
      {BRAND.UPSTREAM_TAB_LABEL}
    </Link>
  );
}

/** GitHub draws `code` in a title as code; so does DAEX. */
export function UpstreamTitle({ children }: { children: string }) {
  const parts = children.split(/`([^`]+)`/g);
  if (parts.length === 1) return <>{children}</>;
  return <>{parts.map((part, index) => (index % 2 ? <code key={index} className="up-code">{part}</code> : part))}</>;
}

/** Why an issue can't be started, in one short line. */
export function upstreamTakenText(taken: CloudUpstreamTaken): string {
  if (taken.by === "pull") return `Pull request #${taken.number} is open for it`;
  if (taken.by === "person") return `${taken.login} is working on it`;
  return `Someone on ${BRAND.UPSTREAM_TAB_LABEL} started it`;
}

export function UpstreamPullIcon({ state, size = 14 }: { state: "open" | "draft" | "merged" | "closed"; size?: number }) {
  const Glyph = state === "merged" ? GitMerge : GitPullRequest;
  return <Glyph size={size} weight="bold" color={`var(--pr-${state})`} aria-hidden className="shrink-0" />;
}

/** The page has nothing to draw yet: why, and what to do about it. */
export function UpstreamMessage({ title, children, action }: { title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="up-message">
      <UpstreamCard label={title}>
        <div className="up-message-body">
          <h1>{title}</h1>
          {children ? <p>{children}</p> : null}
          {action}
        </div>
      </UpstreamCard>
    </div>
  );
}
