import { describe, expect, it } from "vitest";
import { createAppControlPageSize, type AppControlPageSizeTarget } from "./appControlPageSize";

const FIRST: AppControlPageSizeTarget = { sessionId: "app-1", targetId: "page-1", endpoint: "ws://one" };
const SECOND: AppControlPageSizeTarget = { sessionId: "app-2", targetId: "page-2", endpoint: "ws://two" };

/** An app whose page follows the override of whichever socket holds it. */
function fakeApp(options: { refuses?: boolean } = {}) {
  const sockets: Array<{ endpoint: string; size: string | null; closed: boolean; drop: () => void }> = [];
  const connect = async (endpoint: string) => {
    const listeners = new Set<() => void>();
    let inner = { width: 1_200, height: 800 };
    const socket = {
      endpoint,
      size: null as string | null,
      closed: false,
      // Chromium drops a session's override with its socket.
      drop: () => {
        socket.closed = true;
        socket.size = null;
        for (const listener of listeners) listener();
      },
    };
    sockets.push(socket);
    return {
      send: async <T,>(method: string, params?: Record<string, unknown>): Promise<T> => {
        if (socket.closed) throw new Error("CDP connection closed.");
        if (method === "Emulation.canEmulate") return { result: true } as T;
        if (method === "Emulation.setDeviceMetricsOverride") {
          if (options.refuses) throw new Error(`'${method}' wasn't found`);
          inner = { width: Number(params?.width), height: Number(params?.height) };
          socket.size = `${inner.width}x${inner.height}`;
        }
        return (method === "Runtime.evaluate" ? { result: { value: inner } } : {}) as T;
      },
      close: async () => socket.drop(),
      isClosed: () => socket.closed,
      onClose: (listener: () => void) => {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
    };
  };
  const inEffect = () => sockets.filter((socket) => socket.size).map((socket) => `${socket.endpoint} ${socket.size}`);
  return { connect, sockets, inEffect };
}

describe("createAppControlPageSize", () => {
  it("keeps a size across viewers and never carries it to another app", async () => {
    let target: AppControlPageSizeTarget | null = FIRST;
    const app = fakeApp();
    const sizes = createAppControlPageSize({ currentTarget: () => target, connect: app.connect });

    await Promise.all([sizes.resize({ width: 400, height: 860 }), sizes.resize({ width: 834, height: 1_112 })]);
    expect(app.inEffect()).toEqual(["ws://one 834x1112"]);
    expect(await sizes.state()).toEqual({ supported: true, resized: true, width: 834, height: 1_112 });

    // Another app takes the first one's place.
    target = SECOND;
    sizes.releaseIfMoved();
    expect(app.inEffect()).toEqual([]);
    expect(await sizes.state()).toMatchObject({ resized: false });
    await expect(sizes.resize({ sessionId: "app-1", targetId: "page-1", width: 400, height: 860 })).rejects.toThrow();
    expect(await sizes.resize({ restore: true })).toMatchObject({ resized: false });
    expect(app.inEffect()).toEqual([]);

    // The app quits: its size goes with the socket.
    await sizes.resize({ width: 400, height: 860 });
    app.sockets.find((socket) => socket.size)?.drop();
    expect(await sizes.state()).toMatchObject({ resized: false });
  });

  it("leaves no size behind when the app changes under a resize or has no such command", async () => {
    let target: AppControlPageSizeTarget | null = FIRST;
    const app = fakeApp();
    const sizes = createAppControlPageSize({
      currentTarget: () => target,
      connect: async (endpoint) => {
        target = SECOND;
        return await app.connect(endpoint);
      },
    });
    await expect(sizes.resize({ width: 400, height: 860 })).rejects.toThrow();
    expect(app.sockets.every((socket) => socket.closed)).toBe(true);

    const refusing = fakeApp({ refuses: true });
    const unsupported = createAppControlPageSize({ currentTarget: () => FIRST, connect: refusing.connect });
    expect(await unsupported.state()).toMatchObject({ supported: true });
    await expect(unsupported.resize({ width: 400, height: 860 })).rejects.toThrow();
    expect(await unsupported.state()).toEqual({ supported: false, resized: false, width: null, height: null });
    expect(refusing.sockets.every((socket) => socket.closed)).toBe(true);
  });
});
