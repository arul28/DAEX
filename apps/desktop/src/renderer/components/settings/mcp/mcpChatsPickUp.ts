import { parseLoopbackUrl } from "../../../../shared/remoteLoopbackUrl";

export const MCP_CHATS_PICK_UP = "Idle chats pick up changes on your next message. Relaunch open CLIs to update them.";

export function mcpLocalAddressHint(url?: string): string | null {
  return parseLoopbackUrl(url)
    ? "Each computer connects to itself at this address. Select only computers running this server."
    : null;
}
