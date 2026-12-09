import type { OpenProjectBinding } from "../../shared/types";
import type { WorkSidebarTab } from "../state/appStore";
import type { WorkToolShowSurface } from "../../shared/types/workToolShow";
import type { ToolHold, ToolHoldEnded, ToolHoldKind } from "../../shared/types/toolHolds";
import { noteToolHold, noteToolHoldEnded } from "../state/toolHoldStore";
import { showWorkToolSurfaceLocally } from "./workToolShowRequests";

/** The hold a Work tool's tab stands for; null for a tool an agent does not drive with its hands. */
export function holdKindForWorkTool(tool: WorkSidebarTab | string | null | undefined): ToolHoldKind | null {
  switch (tool) {
    case "browser":
      return "browser";
    case "ios":
      return "ios";
    case "android":
      return "android";
    case "mac-desktop":
    case "windows-desktop":
      return "screen";
    default:
      return null;
  }
}

/** The surface `daex ui show` names for a held tool. */
export function showSurfaceForHoldKind(kind: ToolHoldKind): WorkToolShowSurface {
  switch (kind) {
    case "browser":
      return "browser";
    case "ios":
      return "apple";
    case "android":
      return "android";
    case "screen":
      return "mac-desktop";
  }
}

/**
 * Take a chat's tool on the brain that runs it. The store is updated from the
 * answer at once, so the bar and the card agree before the event lands.
 */
export async function takeOverChatTool(args: {
  chatSessionId: string;
  kind: ToolHoldKind;
  laneId: string | null;
  pin: OpenProjectBinding | null;
}): Promise<ToolHold | null> {
  const api = window.ade?.workTools;
  // No pin: the chat runs on this window's own brain.
  if (!api?.takeOver) return null;
  const result = await api.takeOver({ chatSessionId: args.chatSessionId, kind: args.kind, laneId: args.laneId }, args.pin);
  if (result?.hold) noteToolHold(result.hold);
  return result?.hold ?? null;
}

export async function handBackChatTool(args: {
  chatSessionId: string;
  kind: ToolHoldKind;
  note?: string | null;
  pin: OpenProjectBinding | null;
  /** Nobody pressed Done: the tool or the chat went away from this window. */
  released?: boolean;
}): Promise<ToolHoldEnded | null> {
  const api = window.ade?.workTools;
  if (!api?.handBack) return null;
  const result = await api.handBack({
    chatSessionId: args.chatSessionId,
    kind: args.kind,
    note: args.note ?? null,
    ...(args.released ? { released: true } : {}),
  }, args.pin);
  noteToolHoldEnded(args.chatSessionId, args.kind, result?.ended?.hold.holdId ?? null);
  return result?.ended ?? null;
}

/** Put the held tool on screen wherever this window shows the chat (Work, Chats, a scout). */
export function openHeldTool(chatSessionId: string, kind: ToolHoldKind, laneId: string | null): void {
  void showWorkToolSurfaceLocally(chatSessionId, showSurfaceForHoldKind(kind), laneId).catch(() => {});
}
