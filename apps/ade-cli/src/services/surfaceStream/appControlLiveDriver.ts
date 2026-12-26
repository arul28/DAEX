import { CdpClient } from "../../../../desktop/src/main/services/shared/cdpClient";
import { withTimeout } from "../../../../desktop/src/main/services/shared/withTimeout";
import {
  surfaceAbandonPoint,
  surfaceKeyEvents,
  surfaceModifierBits,
  surfaceMouseEvent,
  type SurfaceGesture,
} from "../../../../desktop/src/shared/surfaceKeys";
import type { SurfaceInputEvent } from "../../../../desktop/src/shared/types/surfaceStream";
import type { SurfacePicture } from "./surfaceLiveInput";
import { messageOf } from "./surfaceStreamErrors";

/**
 * Live input into one lane's App Control app, over a DevTools connection of
 * its own.
 *
 * App Control's click and scroll answer an agent, so they await every command
 * and read the page around it. A person's pointer needs neither: DevTools
 * takes commands in the order they were written, so a batch goes out at once
 * and is awaited only to slow the next one down. The wait is short, because an
 * Electron renderer can leave a lone `mouseMoved` unanswered.
 */

/** How long a batch waits for the page before the next one may go out. */
const ANSWER_WAIT_MS = 60;
/** Unanswered commands past which movement is dropped. Presses and keys never are. */
const MAX_UNANSWERED = 48;
const CONNECT_TIMEOUT_MS = 3_000;
/** A press waits this long to learn whether the window is hidden. A page that answers takes about 1 ms. */
const VISIBILITY_WAIT_MS = 300;
/** A window that is replaced or let go gets this long to take the release of a held button. */
const RELEASE_WAIT_MS = 1_000;

type Point = { x: number; y: number };
type Command = [method: string, params: Record<string, unknown>];
type Gesture = SurfaceGesture & {
  at: Point;
  moved: boolean;
  /** The window was hidden at the press, where Chromium drops real mouse input. */
  hidden: boolean;
};
type Connection = {
  endpoint: string;
  client: CdpClient;
  gesture: Gesture | null;
  unanswered: number;
  hidden: boolean;
};

export function createAppControlLiveDriver(deps: {
  /** The lane's connected app right now. Null when it is another session or gone. */
  endpointFor: (laneId: string, sessionId: string) => string | null;
  /** App Control's own click, which reaches a hidden window through its page. */
  clickHidden: ((args: { laneId: string; sessionId: string } & Point) => Promise<unknown>) | null;
  debug: (event: string, data: Record<string, unknown>) => void;
}) {
  const connections = new Map<string, Promise<Connection>>();

  const readHidden = async (connection: Connection): Promise<void> => {
    const answer = await connection.client.send<{ result?: { value?: unknown } }>("Runtime.evaluate", {
      expression: "document.visibilityState",
      returnByValue: true,
    }).catch(() => null);
    if (answer) connection.hidden = answer.result?.value === "hidden";
  };

  const open = async (endpoint: string): Promise<Connection> => {
    const client = await CdpClient.connect(endpoint, { timeoutMs: CONNECT_TIMEOUT_MS });
    return { endpoint, client, gesture: null, unanswered: 0, hidden: false };
  };

  /** Lets the window go, and the button somebody still holds in it first. */
  const drop = (laneId: string): void => {
    const opening = connections.get(laneId);
    connections.delete(laneId);
    void opening?.then(async (connection) => {
      const [release] = abandon(connection);
      if (release) await withTimeout(connection.client.send(...release), RELEASE_WAIT_MS);
      connection.client.close();
    }, () => {});
  };

  const connectionFor = async (laneId: string, endpoint: string): Promise<Connection> => {
    const current = connections.get(laneId);
    if (current) {
      const connection = await current.catch(() => null);
      if (connection && connection.endpoint === endpoint && !connection.client.isClosed()) return connection;
      // Another window of the app, or a dead socket.
      if (connections.get(laneId) === current) drop(laneId);
    }
    const opening = connections.get(laneId) ?? open(endpoint);
    connections.set(laneId, opening);
    opening.catch(() => {
      if (connections.get(laneId) === opening) connections.delete(laneId);
    });
    return await opening;
  };

  const mouse = (gesture: Gesture, type: Parameters<typeof surfaceMouseEvent>[1], at: Point): Command => [
    "Input.dispatchMouseEvent",
    surfaceMouseEvent(gesture, type, at),
  ];

  /** Ends the held press for somebody who did not mean to let go. */
  const abandon = (connection: Connection): Command[] => {
    const { gesture } = connection;
    connection.gesture = null;
    return gesture && !gesture.hidden ? [mouse(gesture, "mouseReleased", surfaceAbandonPoint(gesture, gesture.at))] : [];
  };

  /** The DevTools commands for one event. */
  const commandsFor = (
    connection: Connection,
    event: SurfaceInputEvent,
    picture: SurfacePicture,
    clickHidden: (at: Point) => void,
  ): Command[] => {
    if (event.t === "text") return [["Input.insertText", { text: event.s }]];
    if (event.t === "key") {
      const { down, up } = surfaceKeyEvents(event.k, event.m, process.platform);
      return [["Input.dispatchKeyEvent", down], ["Input.dispatchKeyEvent", up]];
    }
    if (event.t === "ptr" && event.p === "cancel") return abandon(connection);
    const { gesture } = connection;
    const at = { x: event.x * picture.viewportWidth, y: event.y * picture.viewportHeight };
    if (event.t === "wheel") {
      return [["Input.dispatchMouseEvent", {
        type: "mouseWheel",
        ...at,
        deltaX: event.dx * picture.viewportWidth,
        deltaY: event.dy * picture.viewportHeight,
        button: "none",
        modifiers: surfaceModifierBits(event.m),
      }]];
    }
    if (event.p === "down") {
      const next: Gesture = {
        button: event.b ?? "left",
        clickCount: event.c ?? 1,
        modifiers: surfaceModifierBits(event.m),
        at,
        moved: false,
        hidden: connection.hidden,
      };
      connection.gesture = next;
      const lift = gesture && !gesture.hidden ? [mouse(gesture, "mouseReleased", gesture.at)] : [];
      return next.hidden ? lift : [...lift, mouse(next, "mousePressed", at)];
    }
    if (event.p === "up") {
      connection.gesture = null;
      if (!gesture) return [];
      if (!gesture.hidden) return [mouse(gesture, "mouseReleased", at)];
      if (!gesture.moved && gesture.button === "left") clickHidden(at);
      return [];
    }
    if (!gesture) {
      return [["Input.dispatchMouseEvent", { type: "mouseMoved", ...at, button: "none", modifiers: surfaceModifierBits(event.m) }]];
    }
    gesture.at = at;
    gesture.moved = true;
    return gesture.hidden ? [] : [mouse(gesture, "mouseMoved", at)];
  };

  return {
    async send(laneId: string, sessionId: string, events: readonly SurfaceInputEvent[], picture: SurfacePicture | null): Promise<void> {
      const endpoint = deps.endpointFor(laneId, sessionId);
      if (!endpoint || !picture || picture.viewportWidth <= 0 || picture.viewportHeight <= 0) return;
      if (picture.window !== endpoint) {
        // Aimed at a window the app has left. A button held in that one comes up as it is let go.
        drop(laneId);
        return;
      }
      const connection = await connectionFor(laneId, endpoint);
      // Asked at each press: a window can be minimized or restored at any time.
      if (events.some((event) => event.t === "ptr" && event.p === "down")) {
        await withTimeout(readHidden(connection), VISIBILITY_WAIT_MS);
        // The app moved to another window meanwhile: these were meant for the one the person saw.
        if (deps.endpointFor(laneId, sessionId) !== endpoint) return;
      }
      const answers: Array<Promise<unknown>> = [];
      const clickHidden = (at: Point): void => {
        if (deps.clickHidden) answers.push(deps.clickHidden({ laneId, sessionId, ...at }).catch(() => {}));
      };
      for (const event of events) {
        const isMove = event.t === "ptr" && event.p === "move";
        if (isMove && connection.unanswered >= MAX_UNANSWERED) continue;
        let commands: Command[];
        try {
          commands = commandsFor(connection, event, picture, clickHidden);
        } catch (error) {
          // A key this keyboard map does not know. The rest of the batch still goes.
          deps.debug("surface_stream.app_control_event_refused", { laneId, error: messageOf(error) });
          continue;
        }
        for (const [method, params] of commands) {
          connection.unanswered += 1;
          answers.push(connection.client.send(method, params).catch(() => {}).finally(() => {
            connection.unanswered -= 1;
          }));
        }
      }
      await withTimeout(Promise.all(answers), ANSWER_WAIT_MS);
    },
    /** Nobody drives the app any more. */
    end: drop,
    dispose(): void {
      for (const laneId of [...connections.keys()]) drop(laneId);
    },
  };
}
