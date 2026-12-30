/**
 * The one way to connect OpenCode's paid services (Zen, Go): an API key from
 * the OpenCode Console. The key is added on the API keys page, the same page
 * every other API key uses. `useConsoleKey` says whether a key is there.
 */
import { useCallback } from "react";
import { useNavigate } from "react-router-dom";
import { settingsRouteFor } from "../../settingsManifest";
import type { ConsoleKeyState } from "./useConsoleKey";
import "./openCodeAccounts.css";

/** Names the key to add on the API keys page. A page that does not know it opens as usual. */
const CONNECT_PARAM = "connect";

export function useOpenApiKeysPage(): (connect?: "opencode") => void {
  const navigate = useNavigate();
  return useCallback((connect) => {
    const [path, hash] = settingsRouteFor("agents.api-connections").split("#");
    const query = connect ? `${path!.includes("?") ? "&" : "?"}${CONNECT_PARAM}=${connect}` : "";
    navigate(`${path}${query}${hash ? `#${hash}` : ""}`);
  }, [navigate]);
}

/** "Connect OpenCode" while the account has no key, "Manage" after that. An unread account is not called unconnected. */
export function ConnectOpenCodeButton({ consoleKey }: { consoleKey: ConsoleKeyState }) {
  const openApiKeys = useOpenApiKeysPage();
  // The label waits for the read, so it does not change under the pointer.
  if (!consoleKey.settled && !consoleKey.connected) return null;
  // The API keys page says why a list can't be read, and has its own "Try again".
  if (consoleKey.connected || consoleKey.failed) {
    return (
      <button type="button" className="kit-btn" data-size="sm" aria-label={consoleKey.connected ? "Manage OpenCode" : undefined} onClick={() => openApiKeys()}>
        {consoleKey.connected ? "Manage" : "Open API keys"}
      </button>
    );
  }
  return (
    <button type="button" className="kit-btn kit-btn-primary" data-size="sm" onClick={() => openApiKeys("opencode")}>
      Connect OpenCode
    </button>
  );
}
