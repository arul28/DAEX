import React from "react";
import { isStreamerModeEnabled } from "../../lib/streamerMode";
import { showToast } from "../app/toast/toastStore";
import { laneShareDisplayName, type LaneSharePresetName } from "../../../shared/laneShareRights";
import type { LaneShareGivenEntry } from "../../../shared/types/laneShare";
import { formatLaneShareAgo } from "./laneShareModel";

/**
 * Who a person of a share is, the same way on every owner surface: their
 * account name once they accepted, else the address or GitHub login the owner
 * typed. The avatar is their initials on a hue drawn from that identity, so the
 * same person has the same colour in the Share button, the popover and the
 * lane list. A ring says they are connected now.
 */

export type LaneSharePerson = {
  /** What the row says first. */
  name: string;
  /** The second identity, when the name is an account name (their address or @login). */
  handle: string | null;
  /** Stable seed for the avatar hue. */
  seed: string;
};

export function laneSharePerson(entry: Pick<LaneShareGivenEntry, "grantId" | "receiverEmail" | "receiverLabel" | "receiverGithubLogin">): LaneSharePerson {
  const label = laneShareDisplayName(entry.receiverLabel ?? null);
  const github = entry.receiverGithubLogin ? `@${entry.receiverGithubLogin}` : null;
  const address = entry.receiverEmail ?? null;
  const handle = address ?? github;
  const seed = (address ?? entry.receiverGithubLogin ?? entry.grantId).toLowerCase();
  if (label) return { name: label, handle: handle && handle !== label ? handle : null, seed };
  return { name: handle ?? "Guest", handle: address && github ? github : null, seed };
}

/** A requester as the owner sees them (from their account). */
export function laneShareRequester(request: { requesterLabel: string | null; requesterEmail: string | null; requesterGithubLogin: string | null; requesterUserId: string }): LaneSharePerson {
  const label = laneShareDisplayName(request.requesterLabel);
  const github = request.requesterGithubLogin ? `@${request.requesterGithubLogin}` : null;
  const handle = request.requesterEmail ?? github;
  const seed = (request.requesterEmail ?? request.requesterGithubLogin ?? request.requesterUserId).toLowerCase();
  if (label) return { name: label, handle: handle && handle !== label ? handle : null, seed };
  return { name: handle ?? "Someone", handle: null, seed };
}

// Check when the user acts, including callbacks on already visible toasts.
// A visible name or @handle still identifies a person. A masked email does not.
export function requireVisibleRecipient(label: string): boolean {
  // A leading @ can be a GitHub handle. A later one can be an address.
  if (label.indexOf("@", 1) < 0 || !isStreamerModeEnabled()) return true;
  showToast({
    tone: "warning",
    title: "Check the email address first",
    message: "Stop sharing your screen and turn off Streamer mode to verify the recipient.",
    report: false,
  });
  return false;
}

function initialsOf(name: string, max = 2): string {
  const clean = name.replace(/^@/, "").split("@")[0] ?? name;
  const words = clean.split(/[\s._-]+/).filter(Boolean);
  const letters = words.length >= 2 ? `${words[0]![0]}${words[1]![0]}` : clean.slice(0, 2);
  return letters.slice(0, max).toUpperCase() || "?";
}

/** A hue from the identity (FNV-1a), away from the app's status reds and greens. */
function hueOf(seed: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  // 190..330 and 20..60: blues, violets, magentas and ambers.
  const slot = (hash >>> 0) % 180;
  return slot < 140 ? 190 + slot : 20 + (slot - 140);
}

export function LaneShareAvatar({
  person,
  size = 26,
  here = false,
  pending = false,
  className,
}: {
  person: Pick<LaneSharePerson, "name" | "seed">;
  size?: number;
  /** Connected now: the ring. */
  here?: boolean;
  /** Invited, not in yet: a dashed outline instead of a fill. */
  pending?: boolean;
  className?: string;
}) {
  const hue = hueOf(person.seed);
  return (
    <span
      className={className ? `ade-ls-avatar ${className}` : "ade-ls-avatar"}
      data-here={here || undefined}
      data-pending={pending || undefined}
      style={{ "--ls-hue": hue, width: size, height: size, fontSize: Math.round(size * (size < 22 ? 0.5 : 0.4)) } as React.CSSProperties}
      aria-hidden
    >
      {initialsOf(person.name, size < 22 ? 1 : 2)}
    </span>
  );
}

/** Up to three faces, overlapping; the people connected now come first. */
export function LaneShareFaces({ people, max = 3, size = 18 }: { people: Array<{ person: LaneSharePerson; here: boolean }>; max?: number; size?: number }) {
  const shown = [...people].sort((a, b) => Number(b.here) - Number(a.here)).slice(0, max);
  const more = people.length - shown.length;
  return (
    <span className="ade-ls-faces" aria-hidden>
      {shown.map(({ person, here }) => <LaneShareAvatar key={person.seed} person={person} here={here} size={size} />)}
      {more > 0 ? <span className="ade-ls-faces-more" style={{ height: size, minWidth: size }}>+{more}</span> : null}
    </span>
  );
}

/**
 * The three roles the popover offers, over the four presets the host knows.
 * Feedback is Suggest (comments and draft messages); an older Comment share
 * reads as Feedback too, and its exact rights show in Customize.
 */
export type LaneShareRole = "view" | "feedback" | "collaborate";

export const LANE_SHARE_ROLES: ReadonlyArray<{ role: LaneShareRole; preset: LaneSharePresetName; label: string; hint: string }> = [
  { role: "view", preset: "watch", label: "View", hint: "Watch chats and terminals. Read-only." },
  { role: "feedback", preset: "suggest", label: "Feedback", hint: "Comment and draft messages." },
  { role: "collaborate", preset: "collaborate", label: "Collaborate", hint: "Run agent turns and start chats." },
];

/** What a role lets the GUEST do, in the guest's words (`owner` sends their drafts). */
export function laneShareRoleGuestHint(role: LaneShareRole | "custom", owner: string): string | null {
  switch (role) {
    case "view": return "Watch chats and terminals. Read-only.";
    case "feedback": return `Comment and draft messages for ${owner}.`;
    case "collaborate": return `Run agent turns and start chats within ${owner}'s limits.`;
    default: return null;
  }
}

export function laneShareRoleOf(preset: LaneSharePresetName | "custom" | string | null | undefined): LaneShareRole | "custom" {
  switch (preset) {
    case "watch": return "view";
    case "comment":
    case "suggest": return "feedback";
    case "collaborate": return "collaborate";
    default: return "custom";
  }
}

export function laneShareRoleLabel(role: LaneShareRole | "custom"): string {
  return LANE_SHARE_ROLES.find((entry) => entry.role === role)?.label ?? "Custom";
}

export function laneSharePresetOf(role: LaneShareRole): LaneSharePresetName {
  return LANE_SHARE_ROLES.find((entry) => entry.role === role)?.preset ?? "suggest";
}

/** The second line of a person: here now, last seen, or where the invite stands. */
export function laneSharePresenceText(entry: Pick<LaneShareGivenEntry, "state" | "connectedDevices" | "lastSeenAt" | "inviteExpiresAt">, now: number): string {
  if (entry.state === "pending") {
    if (entry.inviteExpiresAt != null && entry.inviteExpiresAt > now) {
      const hours = Math.max(1, Math.round((entry.inviteExpiresAt - now) / 3_600_000));
      return `Invited (${hours}h left)`;
    }
    return "Invited";
  }
  if (entry.state === "expired") return "Invite expired";
  if (entry.connectedDevices > 0) return "Here now";
  if (entry.lastSeenAt != null) return `Last seen ${formatLaneShareAgo(entry.lastSeenAt, now)}`;
  return "Not opened yet";
}
