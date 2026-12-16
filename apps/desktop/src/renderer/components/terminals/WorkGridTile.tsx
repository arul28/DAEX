import { createContext, useCallback, useContext, useRef, useSyncExternalStore, type ReactNode } from "react";
import type { OpenProjectBinding, TerminalSessionSummary } from "../../../shared/types";
import { liveSessionToolUse, sessionToolUseKey, type SessionToolUse } from "../../../shared/sessionToolUse";
import { primarySessionLabel } from "../../lib/sessions";
import { useProjectPageShown } from "../../lib/projectPageShown";
import { effectiveRuntimeBinding, laneOnMachineKey } from "../../lib/chatMachineRouting";
import { useAppStore, type WorkSidebarTab } from "../../state/appStore";
import { getMacDesktopFrame, subscribeMacDesktopFrame, type MacDesktopFrame } from "../chat/macDesktopFrameStore";
import { macDesktopStatusKey, useMacDesktopStatusEntry } from "../chat/macDesktopStatusStore";
import { sessionToolUseLabel, ToolGlyph, toolTab } from "./SessionToolUseMarks";
import { toolDeviceKind, type OpenedDevice } from "./workToolCatalog";
import { desktopToolProductName, hostDesktopTool, isDesktopWorkTool } from "./workTools";

/**
 * One tile of the Work grid or the Focus grid: the session's own surface, and
 * under it a strip for the screen that the session has.
 *
 * A grid has no tools pane for each tile, so a tile could not show that its
 * chat drives a simulator or a desktop. The strip says which screen it is and
 * opens it in the tools pane.
 *
 * The strip only reads what the renderer already holds: the session's own
 * tool-use record, the last picture in `macDesktopFrameStore` and the status
 * that the desktop pane read. It starts no read, stream, capture or timer. A
 * tile with no screen draws no strip.
 */

/**
 * Opens `tool` for this session, beside its chat, on the machine that `use`
 * names. A null `use` is the lane's own desktop, on the chat's own machine.
 */
export type OpenWorkGridTool = (session: TerminalSessionSummary, tool: WorkSidebarTab, use: SessionToolUse | null) => void;

/**
 * The tool that the pane beside the grid shows, and the session it shows it
 * for. A context, so that a change renders the strips and not the grid with
 * every chat in it. Null while the pane is closed, and in the Focus grid,
 * which has no pane. `openedDevice` names the machine while the pane shows a
 * device that a tile opened; else the pane's own choice decides the machine.
 */
export const WorkGridPaneToolContext = createContext<{
  sessionId: string;
  tool: WorkSidebarTab;
  openedDevice: OpenedDevice | null;
} | null>(null);

type TileScreen = { use: SessionToolUse; tab: WorkSidebarTab };

/**
 * The screen that the pane shows now, so its button is not drawn. When two
 * machines have the tool and the pane's machine is not known, that is none:
 * a button too many is better than a screen that cannot be opened.
 */
function screenInPane(
  screens: readonly TileScreen[],
  pane: { tool: WorkSidebarTab; openedDevice: OpenedDevice | null } | null,
): TileScreen | null {
  if (!pane) return null;
  const opened = pane.openedDevice;
  if (opened) {
    return screens.find(({ use, tab }) => toolDeviceKind(tab) === opened.kind
      && (use.machineKey ?? null) === (opened.use?.machineKey ?? null)) ?? null;
  }
  const same = screens.filter(({ tab }) => tab === pane.tool);
  return same.length === 1 ? same[0]! : null;
}

/**
 * The stored picture changes four times a second while a desktop pane plays.
 * A thumbnail does not need that, so a tile takes a new one at most this often.
 */
const PICTURE_MIN_AGE_MS = 5_000;

function useLanePicture(key: string | null): MacDesktopFrame | null {
  const held = useRef<MacDesktopFrame | null>(null);
  const subscribe = useCallback(
    (listener: () => void) => (key ? subscribeMacDesktopFrame(key, listener) : () => undefined),
    [key],
  );
  const snapshot = useCallback(() => {
    const next = getMacDesktopFrame(key);
    const current = held.current;
    // A cleared picture (the desktop closed, the account changed) goes at once.
    if (!next || !current || current.key !== next.key || next.at - current.at >= PICTURE_MIN_AGE_MS) {
      held.current = next;
    }
    return held.current;
  }, [key]);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const dayAndClock = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

function pictureTime(at: number): string {
  const date = new Date(at);
  return (date.toDateString() === new Date().toDateString() ? clock : dayAndClock).format(date);
}

export function WorkGridTile({
  session,
  runtimePin,
  onOpenTool,
  children,
}: {
  session: TerminalSessionSummary;
  /** The session's machine, or null for the tab's own. */
  runtimePin: OpenProjectBinding | null;
  onOpenTool?: OpenWorkGridTool;
  children: ReactNode;
}) {
  return (
    <div className="flex h-full min-h-0 w-full flex-col">
      <div className="min-h-0 w-full flex-1">{children}</div>
      {onOpenTool ? (
        <TileScreens session={session} runtimePin={runtimePin} onOpenTool={onOpenTool} />
      ) : null}
    </div>
  );
}

function TileScreens({
  session,
  runtimePin,
  onOpenTool,
}: {
  session: TerminalSessionSummary;
  runtimePin: OpenProjectBinding | null;
  onOpenTool: OpenWorkGridTool;
}) {
  const paneTool = useContext(WorkGridPaneToolContext);
  const pane = paneTool?.sessionId === session.id ? paneTool : null;
  // Two machines can have a lane with the same id, so the picture is asked for
  // by lane and machine. An unknown machine proves nothing and gets none. A
  // parked page follows no pictures.
  const bound = useAppStore((state) => state.projectBinding);
  const machine = effectiveRuntimeBinding(runtimePin, bound);
  const pageShown = useProjectPageShown();
  const picture = useLanePicture(
    pageShown && machine && session.laneId ? laneOnMachineKey(machine, null, session.laneId) : null,
  );
  const desktop = useMacDesktopStatusEntry(
    picture ? macDesktopStatusKey(picture.laneId, runtimePin) : null,
  )?.status;
  const screens = liveSessionToolUse(session.toolUse, session).flatMap((use) => {
    const tab = toolTab(use);
    // The pane's browser is never another machine's, so that use has no button.
    return tab && (!use.machineKey || toolDeviceKind(tab)) ? [{ use, tab }] : [];
  });
  // The picture is of the lane's own desktop, so a desktop on another machine
  // never takes it.
  const ownDesktop = screens.find(({ use }) => use.tool === "desktop" && !use.machineKey);
  const inPane = screenInPane(screens, pane);
  const shown = screens.filter((screen) => screen !== inPane);
  // With no `ownDesktop`, a desktop in `screens` is on another machine.
  const ownDesktopInPane = pane != null && isDesktopWorkTool(pane.tool)
    && (pane.openedDevice ? !pane.openedDevice.use?.machineKey : !screens.some(({ tab }) => isDesktopWorkTool(tab)));
  const title = primarySessionLabel(session);
  // The lane's desktop when this session does not use it now: its last picture.
  const pictureOnly = picture && desktop?.display && !ownDesktop && !ownDesktopInPane
    ? { picture, platform: desktop.platform, tab: hostDesktopTool({ hostPlatform: desktop.platform }) }
    : null;
  if (!shown.length && !pictureOnly) return null;
  return (
    <div className="ade-work-grid-screens" role="group" aria-label={`Screens for ${title}`} data-testid="work-grid-screens">
      {shown.map(({ use, tab }) => (
        <ScreenButton
          key={sessionToolUseKey(use)}
          use={use}
          name={sessionToolUseLabel(use)}
          picture={use === ownDesktop?.use ? picture : null}
          inUse
          chatTitle={title}
          onOpen={() => onOpenTool(session, tab, use)}
        />
      ))}
      {pictureOnly ? (
        <ScreenButton
          use={null}
          name={desktopToolProductName(pictureOnly.tab, pictureOnly.platform)}
          picture={pictureOnly.picture}
          inUse={false}
          chatTitle={title}
          onOpen={() => onOpenTool(session, pictureOnly.tab, null)}
        />
      ) : null}
    </div>
  );
}

function ScreenButton({
  use,
  name,
  picture,
  inUse,
  chatTitle,
  onOpen,
}: {
  use: SessionToolUse | null;
  name: string;
  picture: MacDesktopFrame | null;
  inUse: boolean;
  chatTitle: string;
  onOpen: () => void;
}) {
  // The picture is old by nature, so it always carries its time.
  const pictureLabel = picture ? `Last picture ${pictureTime(picture.at)}` : null;
  const detail = [inUse ? "In use" : null, pictureLabel].filter(Boolean).join(", ");
  return (
    <button
      type="button"
      className="ade-work-grid-screen"
      title={`Open ${name}`}
      aria-label={`Open ${name} for ${chatTitle}. ${detail}.`}
      onClick={onOpen}
    >
      {picture ? (
        <img className="ade-work-grid-screen-picture" src={picture.dataUrl} alt="" draggable={false} decoding="async" />
      ) : use ? (
        <span className="ade-work-grid-screen-glyph"><ToolGlyph use={use} size={16} plain={false} /></span>
      ) : null}
      <span className="min-w-0 flex-1 text-left">
        <span className="block truncate text-[12px] font-medium leading-4 text-fg">{name}</span>
        <span className="block truncate text-[11px] leading-4 text-muted-fg">{detail}</span>
      </span>
      <span className="shrink-0 text-[12px] font-medium text-fg/85">Open</span>
    </button>
  );
}
