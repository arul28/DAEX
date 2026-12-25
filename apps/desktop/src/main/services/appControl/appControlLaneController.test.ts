import vm from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { scrollProbeAnswer, scrollProbeSource, type ScrollProbePhase } from "../builtInBrowser/webInput";
import { createAppControlAgentActions, type AppControlAgentActionDeps } from "./appControlAgentActions";
import { createAppControlLaneController, type AppControlLaneControllerContext } from "./appControlLaneController";

/** Terminals that only exit when the test says so. */
function fakePtyService() {
  const exitListeners = new Set<(event: { sessionId: string; exitCode: number | null }) => void>();
  const live = new Set<string>();
  const signals: string[] = [];
  let next = 1;
  const opening = { hold: Promise.resolve() };
  return {
    signals,
    opening,
    exit: (sessionId: string) => {
      live.delete(sessionId);
      for (const listener of [...exitListeners]) listener({ sessionId, exitCode: 0 });
    },
    service: {
      create: async () => {
        await opening.hold;
        const sessionId = `terminal-${next++}`;
        live.add(sessionId);
        return { sessionId, ptyId: `pty-${sessionId}`, pid: null };
      },
      onExit: (listener: (event: { sessionId: string; exitCode: number | null }) => void) => {
        exitListeners.add(listener);
        return () => exitListeners.delete(listener);
      },
      signalTerminal: ({ terminalId, signal }: { terminalId: string; signal: string }) => {
        signals.push(`${terminalId} ${signal}`);
      },
      hasLivePty: (sessionId: string) => live.has(sessionId),
      retireAgentShell: () => {},
      holdAgentShell: () => () => {},
      canRelaunchAgentShell: () => false,
    },
  };
}

describe("an agent's scroll", () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] }); });
  afterEach(() => { vi.useRealTimers(); });

  /** A page with one scroller; `takesWheel: false` is a covered window, which drops wheel input. */
  const page = ({ takesWheel = true, viewport = { clientWidth: 1000, clientHeight: 700 } as object | null, reachable = true } = {}) => {
    const log: string[] = [];
    let moved = 0;
    const client = {
      send: async (method: string, params: Record<string, unknown> = {}): Promise<any> => {
        if (method === "Page.getLayoutMetrics") return viewport ? { cssVisualViewport: viewport } : {};
        if (method === "Input.dispatchMouseEvent") {
          log.push(`${params.type} ${params.x},${params.y} by ${params.deltaX},${params.deltaY}`);
          if (takesWheel) moved += Number(params.deltaY);
          return {};
        }
        if (method !== "Runtime.evaluate") return {};
        const phase = /"phase":"(\w+)"/.exec(String(params.expression))?.[1];
        if (!phase) {
          return { result: { value: {
            target: { index: 0, tagName: "div", selector: "#feed", frame: { x: 100, y: 200, width: 300, height: 400 }, center: { x: 250, y: 400 } },
            targetReachable: reachable, targetBlocker: reachable ? null : "div.modal",
          } } };
        }
        if (phase !== "check") log.push(phase);
        if (phase === "script") moved += 600;
        return { result: { value: { found: true, label: "div#feed", movedX: 0, movedY: moved } } };
      },
    };
    const session = { id: "app-1", laneId: null, projectRoot: null, status: "connected" };
    const actions = createAppControlAgentActions({
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
      getActiveSession: () => session,
      updateSession: () => session,
      withCdp: async (fn: (client: unknown, session: unknown) => Promise<unknown>) => fn(client, session),
      enablePageDomain: async () => {},
      normalizeViewportPoint: async (_client: unknown, { x, y }: { x: number; y: number }) => ({ x, y }),
      getLastScreencastFrame: () => null,
    } as unknown as AppControlAgentActionDeps);
    const scroll = async (args: Parameters<typeof actions.agentScroll>[0]) => {
      const done = actions.agentScroll({ observe: false, ...args });
      done.catch(() => {});
      await vi.advanceTimersByTimeAsync(2_000);
      return done;
    };
    return { log, scroll };
  };

  it("with no target turns the wheel in the middle of the view, never at its corner", async () => {
    const known = page();
    await known.scroll({ deltaY: 600 });
    expect(known.log).toEqual(["begin", "mouseWheel 500,350 by 0,600", "end"]);
    const unknown = page({ viewport: null });
    await unknown.scroll({ deltaY: 600 });
    expect(unknown.log).toContain("mouseWheel 480,300 by 0,600");
  });

  it("scrolls the page itself, once, when the wheel moved nothing", async () => {
    const { log, scroll } = page({ takesWheel: false });
    expect((await scroll({ deltaY: 600 })).effect).toEqual({ status: "observed", reason: "div#feed scrolled 600 px down" });
    expect(log).toEqual(["begin", "mouseWheel 500,350 by 0,600", "script", "end"]);
  });

  it("scrolls the container itself unless the page canceled this scroll's own wheel, not one turned elsewhere meanwhile", () => {
    const listeners = new Set<(event: object) => void>();
    const panel = (id: string) => ({
      tagName: "DIV", id, className: "", isConnected: true, parentElement: null,
      scrollTop: 0, scrollLeft: 0, clientHeight: 100, clientWidth: 100, scrollHeight: 900, scrollWidth: 100,
      scrollBy({ top }: { top: number }) { this.scrollTop += top; },
      contains(other: unknown) { return other === this; },
    });
    const left = panel("left");
    const right = panel("right");
    const context = vm.createContext({
      document: { scrollingElement: {}, elementFromPoint: (x: number) => (x < 100 ? left : right) },
      getComputedStyle: () => ({ overflowY: "auto", overflowX: "hidden" }),
      addEventListener: (_type: string, listener: (event: object) => void) => listeners.add(listener),
      removeEventListener: (_type: string, listener: (event: object) => void) => listeners.delete(listener),
    });
    const probe = (phase: ScrollProbePhase, x: number) =>
      scrollProbeAnswer(vm.runInContext(scrollProbeSource(phase, { id: `at-${x}`, x, y: 5, dx: 0, dy: 600 }), context));
    const turnWheel = (x: number, canceled: boolean, deltaY = 600) => {
      const wheel = { clientX: x, clientY: 5, deltaX: 0, deltaY, defaultPrevented: false, composedPath: () => [x < 100 ? left : right] };
      // The capture listeners see the wheel before the page's own handler cancels it.
      for (const listener of listeners) listener(wheel);
      wheel.defaultPrevented = canceled;
    };
    // Two scrolls at once, a pixel apart where the panels meet: the page takes the wheel over the right one, and drops the left one's.
    for (const x of [99, 100]) expect(probe("begin", x)).toMatchObject({ found: true });
    turnWheel(99, true, -600);
    turnWheel(99, false);
    turnWheel(100, true);
    expect(probe("script", 99)).toMatchObject({ label: "div#left", movedY: 600 });
    expect(probe("script", 100)).toMatchObject({ label: "div#right", movedY: 0 });
    for (const x of [99, 100]) probe("end", x);
    expect(listeners.size).toBe(0);
  });

  it("knows its own wheel where it landed, also with no target, and never by one in a panel nested at the point", () => {
    const listeners = new Set<(event: object) => void>();
    type Panel = { parentElement: Panel | null; contains(other: Panel | null): boolean; [key: string]: unknown };
    const panel = (id: string, parentElement: Panel | null): Panel => ({
      tagName: "DIV", id, className: "", isConnected: true, parentElement,
      scrollTop: 0, scrollLeft: 0, clientHeight: 100, clientWidth: 100, scrollHeight: 900, scrollWidth: 100,
      scrollBy(this: { scrollTop: number }, { top }: { top: number }) { this.scrollTop += top; },
      contains(other) { return other === this || Boolean(other?.parentElement && this.contains(other.parentElement)); },
    });
    const outer = panel("outer", null);
    const nested = panel("nested", outer);
    const middle = panel("middle", null);
    // The middle of the view is over one panel, the wheel's own point over another.
    const context = vm.createContext({
      innerWidth: 400, innerHeight: 400,
      document: { scrollingElement: {}, elementFromPoint: (x: number) => (x === 200 ? middle : outer) },
      getComputedStyle: () => ({ overflowY: "auto", overflowX: "hidden" }),
      addEventListener: (_type: string, listener: (event: object) => void) => listeners.add(listener),
      removeEventListener: (_type: string, listener: (event: object) => void) => listeners.delete(listener),
    });
    const probe = (phase: ScrollProbePhase, untargeted: boolean) =>
      scrollProbeAnswer(vm.runInContext(scrollProbeSource(phase, { id: `untargeted-${untargeted}`, x: 20, y: 5, dx: 0, dy: 600, untargeted }), context));
    const cancelWheelOn = (...path: Panel[]) => {
      const wheel = { clientX: 20, clientY: 5, deltaX: 0, deltaY: 600, defaultPrevented: false, composedPath: () => path };
      for (const listener of listeners) listener(wheel);
      wheel.defaultPrevented = true;
    };
    expect(probe("begin", true)).toMatchObject({ label: "div#middle" });
    cancelWheelOn(outer);
    expect(probe("script", true)).toMatchObject({ movedY: 0 });
    probe("end", true);

    expect(probe("begin", false)).toMatchObject({ label: "div#outer" });
    cancelWheelOn(nested, outer);
    expect(probe("script", false)).toMatchObject({ movedY: 600 });
    cancelWheelOn(outer);
    expect(probe("script", false)).toMatchObject({ movedY: 600 });
  });

  it("turns the wheel over a named element, and refuses a covered or unclear target or an endless scroll before any input", async () => {
    const open = page();
    await open.scroll({ deltaY: 600, selector: "#feed" });
    expect(open.log).toContain("mouseWheel 250,400 by 0,600");
    const covered = page({ reachable: false });
    await expect(covered.scroll({ deltaY: 600, selector: "#feed" })).rejects.toThrow(/covered by div\.modal/);
    await expect(covered.scroll({ deltaY: 600, x: 5 })).rejects.toThrow(/both x and y/);
    await expect(covered.scroll({ deltaY: 600, x: 5, y: 5, selector: "#feed" })).rejects.toThrow(/not both/);
    await expect(covered.scroll({ deltaY: -100_001 })).rejects.toThrow(/at most 100000 px/);
    expect(covered.log).toEqual([]);
  });
});

describe("an App Control app that is being stopped", () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] }); });
  afterEach(() => { vi.useRealTimers(); });

  const setup = () => {
    const pty = fakePtyService();
    const controller = createAppControlLaneController({
      args: {
        projectRoot: process.cwd(),
        logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
        ptyService: pty.service,
      },
      recording: { isRecording: () => false, stopForAppClosed: async () => null },
      sourceFileCache: new Map(),
    } as unknown as AppControlLaneControllerContext, "lane-1");
    return { pty, controller };
  };
  /** Runs time forward until the call settles; its real I/O (a refused port) gets its turns too. */
  const settle = async <T,>(call: Promise<T>): Promise<T> => {
    let done = false;
    call.then(() => { done = true; }, () => { done = true; });
    while (!done) {
      vi.advanceTimersByTime(50);
      await new Promise((resolve) => setImmediate(resolve));
    }
    return await call;
  };
  const app = { command: "node app.js", cdpPort: 1 };

  it("gives its lane to the next launch, even when its terminal never reports the exit", async () => {
    const { pty, controller } = setup();
    const first = await settle(controller.launch(app));
    await expect(settle(controller.launch(app))).rejects.toThrow(/already has an active session/);

    await settle(controller.stop());
    expect(controller.getSession()?.status).toBe("stopping");
    const second = await settle(controller.launch(app));
    expect(second).toMatchObject({ status: "running", terminalSessionId: "terminal-2" });
    expect(second.id).not.toBe(first.id);
    expect(pty.signals).toContain("terminal-1 SIGKILL");
    await settle(controller.stop({ force: true }));
  });

  it("gives its lane to one of two callers that waited for it, and refuses the other", async () => {
    const { pty, controller } = setup();
    await settle(controller.launch(app));
    await settle(controller.stop());
    const launch = controller.launch(app);
    const connect = controller.connect({ cdpPort: 1 });
    connect.catch(() => {});
    const next = await settle(launch);
    await expect(settle(connect)).rejects.toThrow(/already has an active session/);
    expect(controller.getSession()).toMatchObject({ id: next.id, status: "running" });
    expect(pty.signals.filter((signal) => signal.startsWith("terminal-2"))).toEqual([]);
    await settle(controller.stop({ force: true }));
  });

  it("ends an app whose terminal opened after the lane closed", async () => {
    const { pty, controller } = setup();
    let open!: () => void;
    pty.opening.hold = new Promise((resolve) => { open = resolve; });
    const launch = controller.launch(app);
    launch.catch(() => {});
    for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setImmediate(resolve));
    controller.dispose();
    open();
    await expect(settle(launch)).rejects.toThrow(/closed before the app started/);
    expect(pty.signals).toEqual(["terminal-1 SIGKILL"]);
    expect(controller.getSession()?.status).not.toBe("failed");
  });

  it("does not end the app that took its place when its own slower stop finishes", async () => {
    const { pty, controller } = setup();
    await settle(controller.launch(app));
    const slowStop = controller.stop();
    const next = await settle(controller.launch({ ...app, force: true }));
    pty.exit("terminal-1");
    await settle(slowStop);
    expect(controller.getSession()).toMatchObject({ id: next.id, status: "running" });
    expect(pty.signals.filter((signal) => signal.startsWith("terminal-2"))).toEqual([]);
    await settle(controller.stop({ force: true }));
  });
});
