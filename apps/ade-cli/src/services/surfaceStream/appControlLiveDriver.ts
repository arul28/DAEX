import { CdpClient } from "../../../../desktop/src/main/services/shared/cdpClient";
import { SURFACE_BUTTON_BITS, surfaceKeyEvents, surfaceModifierBits } from "../../../../desktop/src/shared/surfaceKeys";
import type { SurfaceInputButton, SurfaceInputEvent } from "../../../../desktop/src/shared/types/surfaceStream";
import type { SurfacePicture } from "./surfaceLiveInput";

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

type Point = { x: number; y: number };
type Gesture = {
  button: SurfaceInputButton;
  clickCount: number;
  modifiers: number;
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

export type AppControlLiveDriver = ReturnType<typeof createAppControlLiveDriver>;

export function createAppControlLiveDriver(deps: {
  /** The lane's connected app right now. Null when it is another session or gone. */
  endpointFor: (laneId: string, sessionId: string) => string | null;
  /** App Control's own click, which reaches a hidden window through its page. */
  clickHidden: ((args: { laneId: string; sessionId: string } & Point) => Promise<unknown>) | null;
  debug: (event: string, data: Record<string, unknown>) => void;
}) {
  const connections = new Map<string, Promise<Connection>>();

  const readHidden = (connection: Connection): void => {
    void connection.client
      .send<{ result?: { value?: unknown } }>("Runtime.evaluate", { expression: "document.visibilityState", returnByValue: true })
      .then((answer) => {
        connection.hidden = answer.result?.value === "hidden";
      }, () => {});
  };

  const open = async (endpoint: string): Promise<Connection> => {
    const client = await CdpClient.connect(endpoint, { timeoutMs: CONNECT_TIMEOUT_MS });
    const connection: Connection = { endpoint, client, gesture: null, unanswered: 0, hidden: false };
    readHidden(connection);
    return connection;
  };

  const drop = (laneId: string): void => {
    const opening = connections.get(laneId);
    connections.delete(laneId);
    void opening?.then((connection) => connection.client.close(), () => {});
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

  const mouse = (gesture: Gesture, type: string, at: Point): [string, Record<string, unknown>] => [
    "Input.dispatchMouseEvent",
    {
      type,
      ...at,
      button: gesture.button,
      buttons: type === "mouseReleased" ? 0 : SURFACE_BUTTON_BITS[gesture.button],
      modifiers: gesture.modifiers,
      ...(type === "mouseMoved" ? {} : { clickCount: gesture.clickCount }),
    },
  ];

  /** The DevTools commands for one event. */
  const commandsFor = (
    connection: Connection,
    event: SurfaceInputEvent,
    picture: SurfacePicture,
    clickHidden: (at: Point) => void,
  ): Array<[string, Record<string, unknown>]> => {
    if (event.t === "text") return [["Input.insertText", { text: event.s }]];
    if (event.t === "key") {
      const { down, up } = surfaceKeyEvents(event.k, event.m, process.platform);
      return [["Input.dispatchKeyEvent", down], ["Input.dispatchKeyEvent", up]];
    }
    const { gesture } = connection;
    if (event.t === "ptr" && event.p === "cancel") {
      connection.gesture = null;
      if (!gesture || gesture.hidden) return [];
      // Nobody meant to let go here. A press that never moved ends off the
      // page, or it would count as a click.
      return [mouse(gesture, "mouseReleased", gesture.moved ? gesture.at : { x: -1, y: -1 })];
    }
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
      const connection = await connectionFor(laneId, endpoint);
      const answers: Array<Promise<unknown>> = [];
      const clickHidden = (at: Point): void => {
        if (deps.clickHidden) answers.push(deps.clickHidden({ laneId, sessionId, ...at }).catch(() => {}));
      };
      let pressed = false;
      for (const event of events) {
        const isMove = event.t === "ptr" && event.p === "move";
        if (isMove && connection.unanswered >= MAX_UNANSWERED) continue;
        let commands: Array<[string, Record<string, unknown>]>;
        try {
          commands = commandsFor(connection, event, picture, clickHidden);
        } catch (error) {
          // A key this keyboard map does not know. The rest of the batch still goes.
          deps.debug("surface_stream.app_control_event_refused", { laneId, error: error instanceof Error ? error.message : String(error) });
          continue;
        }
        pressed ||= event.t === "ptr" && event.p === "down";
        for (const [method, params] of commands) {
          connection.unanswered += 1;
          answers.push(connection.client.send(method, params).catch(() => {}).finally(() => {
            connection.unanswered -= 1;
          }));
        }
      }
      // For the next press: a window can be minimized or restored at any time.
      if (pressed) readHidden(connection);
      let timer: ReturnType<typeof setTimeout> | null = null;
      await Promise.race([
        Promise.all(answers),
        new Promise((resolve) => {
          timer = setTimeout(resolve, ANSWER_WAIT_MS);
        }),
      ]);
      if (timer) clearTimeout(timer);
    },
    /** Nobody drives the app any more. */
    end: drop,
    dispose(): void {
      for (const laneId of [...connections.keys()]) drop(laneId);
    },
  };
}
