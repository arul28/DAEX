import { useEffect } from "react";
import { useLocation, useNavigate } from "react-router-dom";

import { BRAND } from "../../../shared/brand";
import { showToast } from "../app/toast/toastStore";
import { PROVIDER_COMPUTER_PARAM } from "./SettingsMachineScope";
import {
  CONNECT_A_PROJECT_REASON,
  SETTINGS_LINK_PARAM,
  resolveSettingsLink,
  settingsLinkTab,
  settingsLinkUnavailableReason,
  settingsTabLabel,
  type SettingsTab,
} from "./settingsManifest";

/** A page can become reachable a moment after the link opens (the web app's computer connects). */
const REACHABLE_GRACE_MS = 1_500;

/** The computer a link names: shown here, its list still being read, on no list, or not the web app's own. */
export type SettingsLinkMachine = "here" | "reading" | "gone" | "other";

/**
 * A `daex://settings/<id>` link opens Settings with the id in `?link=`. When
 * this window can't show it, say why; then drop the param, so going back or
 * reopening Settings never repeats the message.
 */
export function useSettingsLinkNotice(active: boolean, tabs: readonly SettingsTab[], machine: SettingsLinkMachine): void {
  const location = useLocation();
  const navigate = useNavigate();
  useEffect(() => {
    if (!active) return undefined;
    const params = new URLSearchParams(location.search);
    const id = params.get(SETTINGS_LINK_PARAM);
    if (id === null) return undefined;
    const say = (title: string, message: string) => showToast({ id: "settings-link", title, message });
    const finish = () => {
      params.delete(SETTINGS_LINK_PARAM);
      navigate({ pathname: location.pathname, search: `?${params.toString()}`, hash: location.hash }, { replace: true, state: { fromLink: true } });
    };
    const link = resolveSettingsLink(id);
    if (!link) {
      say("Setting not found", `This version of ${BRAND.NAME} has no setting with that link.`);
      finish();
      return undefined;
    }
    if (machine === "reading") return undefined;
    if (machine === "gone") {
      // The list of every computer, never another computer in its place.
      const tab = settingsLinkTab(link) === "agents" ? "agents" : "machines";
      say("Computer not found", "The computer in this link is offline or no longer on your account.");
      navigate(`/settings?tab=${tab}`, { replace: true });
      return undefined;
    }
    if (machine === "other") {
      say("Another computer's settings", `${BRAND.NAME} Web shows the connected computer. Open the ${BRAND.NAME} app to change another one.`);
      params.delete("machine");
      params.delete(PROVIDER_COMPUTER_PARAM);
      finish();
      return undefined;
    }
    const reason = settingsLinkUnavailableReason(link, tabs);
    if (!reason) {
      finish();
      return undefined;
    }
    const timer = window.setTimeout(() => {
      const bannerSaysIt = reason === CONNECT_A_PROJECT_REASON && tabs.some((tab) => tab.id === settingsLinkTab(link));
      if (!bannerSaysIt) say(link.kind === "card" ? link.entry.label : settingsTabLabel(link.tab), reason);
      finish();
    }, REACHABLE_GRACE_MS);
    return () => window.clearTimeout(timer);
  }, [active, location.hash, location.pathname, location.search, machine, navigate, tabs]);
}
