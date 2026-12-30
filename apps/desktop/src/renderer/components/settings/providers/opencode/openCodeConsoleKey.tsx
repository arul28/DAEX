/**
 * The one way to connect OpenCode's paid services (Zen, Go): an API key from
 * the OpenCode Console. The key is added on the API keys page, the same page
 * every other API key uses. This file has the button and the short step before
 * that page. `useConsoleKey` says whether a key is there.
 */
import { useCallback, useState } from "react";
import { useNavigate } from "react-router-dom";
import { ArrowUpRight } from "@phosphor-icons/react";
import { BRAND } from "../../../../../shared/brand";
import { openExternalUrl } from "../../../../lib/openExternal";
import { Dialog } from "../../../ui/dialog";
import { settingsRouteFor } from "../../settingsManifest";
import type { ConsoleKeyState } from "./useConsoleKey";
import "./openCodeAccounts.css";

/** Where the person makes the key. */
const CONSOLE_URL = "https://opencode.ai/auth";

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
  const [connecting, setConnecting] = useState(false);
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
    <>
      <button type="button" className="kit-btn kit-btn-primary" data-size="sm" onClick={() => setConnecting(true)}>Connect OpenCode</button>
      {connecting ? (
        <Dialog
          open
          size="sm"
          title="Connect OpenCode"
          onOpenChange={(open) => { if (!open) setConnecting(false); }}
          actions={[
            { label: "Cancel", variant: "secondary", onClick: () => setConnecting(false) },
            { label: "Add API key", variant: "solid", onClick: () => openApiKeys("opencode"), autoFocus: true },
          ]}
        >
          <ol className="ade-oc-steps">
            <li>Get a key from the <button type="button" className="ade-oc-link" onClick={() => openExternalUrl(CONSOLE_URL)}>OpenCode Console <ArrowUpRight size={12} aria-hidden /></button></li>
            <li>Add it to {BRAND.NAME} and choose your models.</li>
          </ol>
          <p className="ade-oc-intro">Zen uses your OpenCode balance. Go needs a subscription.</p>
        </Dialog>
      ) : null}
    </>
  );
}
