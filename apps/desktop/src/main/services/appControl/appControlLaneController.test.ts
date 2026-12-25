import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
