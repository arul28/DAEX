import { randomUUID } from "node:crypto";
import type { AdeCardPayload, AdeCardPhoneLink } from "../../../shared/adeCard";
import { BRAND } from "../../../shared/brand";

/** How long a published Expo Go phone preview link works. */
const EXPO_PHONE_LINK_HOURS = 4;
const MAX_INSTALL_VERSION_LENGTH = 24;

/** Drops empty strings, control chars, and unresolved Xcode placeholders (`$(MARKETING_VERSION)`). */
export function sanitizeInstallVersion(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  let withoutControls = "";
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    withoutControls += code < 32 || code === 127 ? " " : raw[i];
  }
  const cleaned = withoutControls.replace(/\s+/g, " ").trim();
  if (!cleaned || /\$\([^)]+\)|\$\{[^}]+\}/.test(cleaned)) return null;
  return cleaned.length > MAX_INSTALL_VERSION_LENGTH ? cleaned.slice(0, MAX_INSTALL_VERSION_LENGTH).trimEnd() : cleaned;
}

/**
 * The chat card for an app an agent just made ready for a phone: DAEX Mobile
 * draws "Open on this iPhone"; desktop shows the fallback line. Each run is
 * its own card, so a later link never rewrites an older row.
 */
export function buildApplePhoneLinkCard(
  link:
    | { kind: "install_link"; url: string; appName?: string | null; version?: string | null }
    | { kind: "expo_go"; laneId: string; appName?: string | null; machineDeviceId?: string | null }
    | { kind: "simulator"; laneId: string; appName?: string | null },
  now: Date = new Date(),
): AdeCardPayload {
  const app = link.appName?.trim() || "Your app";
  if (link.kind === "simulator") {
    return {
      cardId: `apple-phone-link:simulator:${randomUUID()}`,
      variant: "apple_phone_link",
      state: "terminal",
      title: `${app} is running`,
      subtitle: "Live from your Mac. Nothing to install.",
      actions: [{ id: "open_on_phone", label: "Watch on this iPhone", kind: "primary" }],
      phoneLink: { kind: "simulator", laneId: link.laneId },
      fallbackText: `${app} is running on this Mac's simulator. Watch it live in ${BRAND.NAME} on your iPhone.`,
    };
  }
  const version = link.kind === "install_link" ? sanitizeInstallVersion(link.version) : null;
  const phoneLink: AdeCardPhoneLink = link.kind === "install_link"
    ? { kind: "install_link", url: link.url, expiresAt: null, ...(version ? { version } : {}) }
    : {
      kind: "expo_go",
      laneId: link.laneId,
      expiresAt: new Date(now.getTime() + EXPO_PHONE_LINK_HOURS * 3_600_000).toISOString(),
      ...(link.machineDeviceId ? { machineDeviceId: link.machineDeviceId } : {}),
    };
  return {
    cardId: `apple-phone-link:${link.kind}:${randomUUID()}`,
    variant: "apple_phone_link",
    state: "terminal",
    title: `${app} is ready`,
    subtitle: link.kind === "install_link" ? "Opens in your browser to install." : "Tap to open it in Expo Go.",
    actions: [{ id: "open_on_phone", label: link.kind === "install_link" ? "Open install link" : "Open on this iPhone", kind: "primary" }],
    phoneLink,
    fallbackText: link.kind === "install_link"
      ? `${app} is ready to install: ${link.url}`
      : `${app} is ready. Open it in ${BRAND.NAME} on your iPhone.`,
  };
}
