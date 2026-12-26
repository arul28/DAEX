import type { OpenProjectBinding } from "../../shared/types";
import type { WorkSidebarTab } from "../state/appStore";
import type { WorkToolShowSurface } from "../../shared/types/workToolShow";
import type { ToolHold, ToolHoldKind } from "../../shared/types/toolHolds";
import { noteToolHold, noteToolHoldEnded, noteToolHoldTakenHere } from "../state/toolHoldStore";
import { showToast } from "../components/app/toast/toastStore";
import { ipcErrorMessage } from "./format";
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
function showSurfaceForHoldKind(kind: ToolHoldKind): WorkToolShowSurface {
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
 * answer at once, so the bar and the card agree before the event lands. A
 * failure is the person's to see: it shows as a toast and resolves null.
 */
export async function takeOverChatTool(args: {
  chatSessionId: string;
  kind: ToolHoldKind;
  laneId: string | null;
  pin: OpenProjectBinding | null;
  /** A touch on the tool's picture (`ToolHold.quiet`). */
  quiet?: boolean;
}): Promise<ToolHold | null> {
  const api = window.ade?.workTools;
  try {
    // No pin: the chat runs on this window's own brain.
    const result = api?.takeOver
      ? await api.takeOver({
        chatSessionId: args.chatSessionId,
        kind: args.kind,
        laneId: args.laneId,
        ...(args.quiet ? { quiet: true } : {}),
      }, args.pin)
      : null;
    if (result?.hold) {
      if (!args.quiet) noteToolHoldTakenHere(result.hold.holdId, args.pin);
      noteToolHold(result.hold);
      return result.hold;
    }
    showToast({ tone: "warning", title: "Couldn't take over", message: "The computer that runs this chat isn't connected.", report: false });
  } catch (error) {
    showToast({ tone: "error", title: "Couldn't take over", message: ipcErrorMessage(error), report: false });
  }
  return null;
}

/** Hand a chat's tool back. Resolves whether the brain took the call; a failure shows as a toast. */
export async function handBackChatTool(args: {
  chatSessionId: string;
  kind: ToolHoldKind;
  note?: string | null;
  pin: OpenProjectBinding | null;
  /** Nobody pressed Done: the tool or the chat went away from this window. */
  released?: boolean;
  /** Only this hold: a newer take-over of the same tool stays open. */
  holdId?: string | null;
}): Promise<boolean> {
  const api = window.ade?.workTools;
  if (!api?.handBack) return false;
  try {
    const result = await api.handBack({
      chatSessionId: args.chatSessionId,
      kind: args.kind,
      note: args.note ?? null,
      ...(args.released ? { released: true } : {}),
      ...(args.holdId ? { holdId: args.holdId } : {}),
    }, args.pin);
    if (!result) {
      showToast({ tone: "warning", title: "Couldn't hand it back", message: "The computer that runs this chat isn't connected.", report: false });
      return false;
    }
    // Only the hold that ended (or the one named, when the brain says it is gone): a newer one stays.
    noteToolHoldEnded(args.chatSessionId, args.kind, result?.ended?.hold.holdId ?? args.holdId ?? null);
    return true;
  } catch (error) {
    showToast({ tone: "error", title: "Couldn't hand it back", message: ipcErrorMessage(error), report: false });
    return false;
  }
}

/** Put the held tool on screen wherever this window shows the chat (Work, Chats, a scout). */
export function openHeldTool(chatSessionId: string, kind: ToolHoldKind, laneId: string | null): void {
  void showWorkToolSurfaceLocally(chatSessionId, showSurfaceForHoldKind(kind), laneId).catch(() => {});
}
