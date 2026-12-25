import { vi } from "vitest";

type Mock = ReturnType<typeof vi.fn>;

/**
 * Loads a fresh `preload.ts` over a stand-in Electron and returns the bridge it
 * gives the page. `invoke` answers the bridge's IPC calls. A test reads `on` to
 * send a main-process event to the listener that the bridge added.
 */
export async function mountPreloadBridge(
  invoke: Mock,
  { on = vi.fn(), removeListener = vi.fn() }: { on?: Mock; removeListener?: Mock } = {},
) {
  let bridge: any;
  vi.resetModules();
  vi.doMock("electron", () => ({
    contextBridge: { exposeInMainWorld: (_name: string, value: unknown) => { bridge = value; } },
    ipcRenderer: { invoke, on, removeListener },
    webFrame: { getZoomLevel: () => 0, setZoomLevel: vi.fn(), getZoomFactor: () => 1 },
  }));
  await import("./preload");
  return { bridge, invoke, on, removeListener };
}
