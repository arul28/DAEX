import { useEffect } from "react";
import { useLocation, useNavigate } from "react-router-dom";

import { BRAND } from "../../../shared/brand";
import { showToast } from "../app/toast/toastStore";
import {
  SETTINGS_ENTRIES,
  SETTINGS_LINK_PARAM,
  resolveSettingsLink,
  settingUnavailableReason,
  settingsLinkTab,
  settingsTabLabel,
  type SettingsLink,
  type SettingsTab,
} from "./settingsManifest";

/** A page can become reachable a moment after the link opens (the web app's computer connects). */
const REACHABLE_GRACE_MS = 1_500;

/** Why this window can't show what the link names, or null when it can. */
export function settingsLinkUnavailableReason(link: SettingsLink, tabs: readonly SettingsTab[]): string | null {
  const tab = settingsLinkTab(link);
  const pageOpen = tabs.some((candidate) => candidate.id === tab);
  // A web-only card's page is the desktop's own version of it.
  if (pageOpen && (link.kind === "page" || link.entry.webOnly)) return null;
  const entry = link.kind === "card" ? link.entry : SETTINGS_ENTRIES.find((candidate) => candidate.tab === tab && !candidate.webOnly);
  const reason = entry ? settingUnavailableReason(entry) : null;
  // The page is out of reach though its card is not: Settings with no project.
  return reason ?? (pageOpen ? null : "Open a project to change this.");
}

/**
 * A `daex://settings/<id>` link opens Settings with the id in `?link=`. When
 * this window can't show it, say why; then drop the param, so going back or
 * reopening Settings never repeats the message.
 */
export function useSettingsLinkNotice(active: boolean, tabs: readonly SettingsTab[]): void {
  const location = useLocation();
  const navigate = useNavigate();
  useEffect(() => {
    if (!active) return undefined;
    const params = new URLSearchParams(location.search);
    const id = params.get(SETTINGS_LINK_PARAM);
    if (id === null) return undefined;
    const finish = () => {
      params.delete(SETTINGS_LINK_PARAM);
      navigate({ pathname: location.pathname, search: `?${params.toString()}`, hash: location.hash }, { replace: true });
    };
    const link = resolveSettingsLink(id);
    if (!link) {
      showToast({ id: "settings-link", title: "Setting not found", message: `This version of ${BRAND.NAME} has no setting with that link.` });
      finish();
      return undefined;
    }
    const reason = settingsLinkUnavailableReason(link, tabs);
    if (!reason) {
      finish();
      return undefined;
    }
    const timer = window.setTimeout(() => {
      showToast({ id: "settings-link", title: link.kind === "card" ? link.entry.label : settingsTabLabel(link.tab), message: reason });
      finish();
    }, REACHABLE_GRACE_MS);
    return () => window.clearTimeout(timer);
  }, [active, location.hash, location.pathname, location.search, navigate, tabs]);
}
