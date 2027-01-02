import { useCallback } from "react";
import { useNavigate } from "react-router-dom";
import { useAppStore } from "../../state/appStore";

/**
 * Goes to a route from Home, as the top bar's Settings button does: the
 * new-tab page holds Home in front of a Settings route, and with no project
 * open Settings is a tab of its own. Any other route is a plain navigation.
 */
export function useOpenSettingsRoute(): (route: string) => void {
  const navigate = useNavigate();
  return useCallback((route: string) => {
    if (route === "/settings" || /^\/settings[/?#]/.test(route)) {
      const shell = useAppStore.getState();
      shell.cancelNewTab();
      if (!shell.project?.rootPath) shell.setStandaloneSettingsOpen(true);
    }
    navigate(route);
  }, [navigate]);
}
