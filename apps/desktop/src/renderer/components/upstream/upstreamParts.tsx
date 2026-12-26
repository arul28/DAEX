import { useId, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { CaretLeft, Lightning, Plus } from "@phosphor-icons/react";
import type { CloudUpstreamProject, CloudUpstreamTaken } from "../../../../../account-directory/src/cloud/contract";
import { BRAND } from "../../../shared/brand";
import { cloudUnitWords } from "../../../shared/cloudUnitWords";
import { githubAvatarAt } from "../../../shared/githubAvatar";
import { UPSTREAM_ADD_ROUTE } from "../../../shared/upstreamRoutes";
import { SceneFrost } from "../../scene/SceneFrost";
import { useCloudAccount } from "../../state/cloudAccountStore";
import type { BotAvatarLook } from "../bots/avatar/BotAvatar";
import { AnchoredMenu } from "../ui/AnchoredMenu";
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

const shortResetDate = (at: number): string =>
  new Date(at).toLocaleDateString("en-US", { month: "short", day: "numeric" });

/**
 * The account's separate monthly free Upstream cloud credits: shown on the
 * start page and in the launch dock so people always know what they have left,
 * that it resets monthly, covers any Upstream computer (any Linux size or Mac),
 * and never counts against their regular monthly DAEX Cloud credits.
 */
export function UpstreamCreditsPill({ variant = "header" }: { variant?: "header" | "dock" }) {
  const account = useCloudAccount(true);
  const credits = account?.upstream?.credits ?? null;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverId = useId();
  const [open, setOpen] = useState(false);
  if (!credits || credits.includedMilli <= 0) return null;
  const words = cloudUnitWords(account);
  const leftText = words.num(credits.leftMilli);
  const totalText = words.num(credits.includedMilli);
  const pctLeft = Math.max(0, Math.min(100, (credits.leftMilli / credits.includedMilli) * 100));
  const empty = credits.leftMilli <= 0;
  const resetText = shortResetDate(credits.resetsAt);
  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={cn(variant === "header" ? "up-back up-credits-pill" : "up-credits-dock")}
        data-empty={empty || undefined}
        aria-expanded={open}
        aria-controls={open ? popoverId : undefined}
        aria-haspopup="dialog"
        onClick={() => setOpen((was) => !was)}
      >
        <Lightning size={12} weight="fill" className="up-credits-icon" aria-hidden />
        {variant === "header" ? (
          <>
            <span className="up-credits-label">
              <b className="kit-num">{leftText}</b>
              <span className="up-credits-of">/{totalText}</span> free {words.noun}
            </span>
            <span className="up-credits-bar" aria-hidden>
              <span style={{ width: `${pctLeft}%` }} />
            </span>
          </>
        ) : (
          <span className="up-credits-label">
            <b className="kit-num">{leftText}</b> free {BRAND.UPSTREAM_TAB_LABEL} {words.noun}
          </span>
        )}
      </button>
      <AnchoredMenu
        id={popoverId}
        open={open}
        anchorRef={triggerRef}
        onClose={() => {
          setOpen(false);
          triggerRef.current?.focus();
        }}
        placement={variant === "header" ? "bottom-end" : "top-start"}
        offset={8}
        className="up-credits-popover"
        role="dialog"
        aria-label={`Free ${BRAND.UPSTREAM_TAB_LABEL} cloud credits`}
      >
        <div className="up-credits-pop-head">
          <span className="up-credits-pop-title">
            <Lightning size={13} weight="fill" className="up-credits-icon" aria-hidden />
            Free {BRAND.UPSTREAM_TAB_LABEL} {words.noun}
          </span>
          <span className="up-credits-pop-badge">Monthly</span>
        </div>
        <div className="up-credits-pop-stat">
          <b className="kit-num">{leftText}</b>
          <span>of {totalText} {words.noun} left · Resets {resetText}</span>
        </div>
        <div className="up-credits-pop-track" aria-hidden>
          <span style={{ width: `${pctLeft}%` }} />
        </div>
        <ul className="up-credits-pop-notes">
          <li>Use freely on any {BRAND.UPSTREAM_TAB_LABEL} computer — any Linux size or Mac.</li>
          <li>Separate from your plan: does not count toward your regular monthly {BRAND.CLOUD_NAME} {words.noun}.</li>
          <li>{empty ? `Used for this month — new work uses your regular ${BRAND.CLOUD_NAME} balance until ${resetText}.` : `Only draws from your regular ${BRAND.CLOUD_NAME} balance if you use all ${totalText}.`}</li>
        </ul>
      </AnchoredMenu>
    </>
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
