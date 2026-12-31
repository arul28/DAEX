import { parseLoopbackUrl } from "../../../../shared/remoteLoopbackUrl";

export const MCP_CHATS_PICK_UP = "Idle chats update on your next message. For Cursor Cloud, start a new chat. Relaunch open provider terminals.";

export function mcpLocalAddressHint(url?: string): string | null {
  return parseLoopbackUrl(url)
    ? "Each computer connects to itself at this address. Select only computers running this server."
    : null;
}
