import { useCallback } from "react";
import { useNavigate } from "react-router-dom";
import { useAppStore } from "../../state/appStore";

/** Closes Settings and shows Home, where the prompt box is. */
export function useLeaveSettingsForHome(): () => void {
  const navigate = useNavigate();
  const setStandaloneSettingsOpen = useAppStore((state) => state.setStandaloneSettingsOpen);
  return useCallback(() => {
    setStandaloneSettingsOpen(false);
    navigate("/work");
  }, [navigate, setStandaloneSettingsOpen]);
}
