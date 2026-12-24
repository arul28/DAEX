import { useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { CaretLeft, Plus } from "@phosphor-icons/react";
import type { CloudUpstreamProject, CloudUpstreamTaken } from "../../../../../account-directory/src/cloud/contract";
import { BRAND } from "../../../shared/brand";
import { githubAvatarAt } from "../../../shared/githubAvatar";
import { UPSTREAM_ADD_ROUTE } from "../../../shared/upstreamRoutes";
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
  const src = failed === url ? undefined : githubAvatarAt(url, size * 2);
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

/** In the top right corner of the start page and of the tasks. */
export function UpstreamAddLink() {
  return (
    <Link to={UPSTREAM_ADD_ROUTE} className="up-back up-add-link">
      <Plus size={12} weight="bold" aria-hidden />
      Add your project
    </Link>
  );
}

/** Why an issue can't be started, in one short line. */
export function upstreamTakenText(taken: CloudUpstreamTaken): string {
  if (taken.by === "pull") return `Pull request #${taken.number} is open for it`;
  if (taken.by === "person") return `${taken.login} is working on it`;
  if (taken.by === "limit") return "This project has as many people at work as it can review";
  return `Someone on ${BRAND.UPSTREAM_TAB_LABEL} started it`;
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
