import { BRAND } from "../../../../shared/brand";
import { plainErrorText } from "../../../lib/plainError";
import { Banner } from "../../ui/notice";
import type { McpRegistryApi } from "./useMcpRegistry";

/** Why every MCP control is disabled, with a retry. Draws nothing while the registry answers. */
export function McpRegistryUnavailableBanner({ registry }: { registry: McpRegistryApi }) {
  if (registry.phase !== "unavailable") return null;
  return (
    <Banner
      layout="inline"
      model={{
        id: "mcp-registry-unavailable",
        tone: "warning",
        title: "MCP servers can't be changed right now",
        detail: `${plainErrorText(registry.message, `${BRAND.NAME}'s background service did not answer.`)}${registry.servers.length ? " You see the copy saved on this computer." : ""}`,
        actions: [{
          label: registry.reloading ? "Trying again…" : "Try again",
          busy: registry.reloading,
          onClick: () => void registry.reload(true),
        }],
      }}
    />
  );
}
