import type { BuiltInBrowserEventPayload, QuitPromptRecording } from "../../../shared/types";
import type { DemoEngine } from "../../../shared/demoVideo/demoContract";
import type { AppControlScreencastRecorderBackend } from "../appControl/appControlRecording";

export type DesktopRecordings = ReturnType<typeof createDesktopRecordings>;

/**
 * The recordings that end when this desktop process does: browser tabs, App
 * Control on Windows and Linux (the brain owns the session, but the desktop
 * holds the capture), and videos the desktop's demo engine is still making.
 *
 * Read by everything that closes a window, quits, restarts or updates, so none
 * of them drops a recording without the person saying so.
 */
export function createDesktopRecordings(deps: {
  /** Any browser tab recording or starting to, in any window. */
  hasBrowserRecording: () => boolean;
  /** App Control recordings of project runtimes inside this process. */
  hasInProcessRecording: () => boolean;
}) {
  const recorderKeys = new Set<string>();
  /** Recording tab id to the window that hosts it. */
  const windowByTab = new Map<string, number>();
  let demoJobs = 0;

  const whileMakingVideo = async <T>(job: () => Promise<T>): Promise<T> => {
    demoJobs += 1;
    try {
      return await job();
    } finally {
      demoJobs -= 1;
    }
  };

  return {
    state(): QuitPromptRecording | null {
      if (deps.hasBrowserRecording() || recorderKeys.size > 0 || deps.hasInProcessRecording()) return "recording";
      return demoJobs > 0 ? "saving" : null;
    },

    /** Whether closing this window ends a browser recording. Other recordings outlive a window. */
    windowHasRecording(windowId: number): boolean {
      if (!deps.hasBrowserRecording()) {
        // A tab closed mid-recording sends no ending of its own.
        windowByTab.clear();
        return false;
      }
      // Recording with no tab named yet: one is starting, and it could be here.
      return windowByTab.size === 0 || [...windowByTab.values()].includes(windowId);
    },

    noteBrowserEvent(payload: BuiltInBrowserEventPayload, windowId: number | null): void {
      if (payload.type !== "recording") return;
      if (payload.recording && windowId != null) windowByTab.set(payload.tabId, windowId);
      else windowByTab.delete(payload.tabId);
    },

    forgetWindow(windowId: number): void {
      for (const [tabId, host] of windowByTab) {
        if (host === windowId) windowByTab.delete(tabId);
      }
    },

    trackRecorder<T extends AppControlScreencastRecorderBackend>(recorder: T): T {
      return {
        ...recorder,
        async start(args: Parameters<T["start"]>[0]) {
          // A refused second start must not hide the recording already running.
          const added = !recorderKeys.has(args.key);
          recorderKeys.add(args.key);
          try {
            return await recorder.start(args);
          } catch (error) {
            if (added) recorderKeys.delete(args.key);
            throw error;
          }
        },
        async stop(key: string) {
          try {
            return await recorder.stop(key);
          } finally {
            recorderKeys.delete(key);
          }
        },
        cancel(key: string) {
          recorderKeys.delete(key);
          recorder.cancel?.(key);
        },
      };
    },

    trackDemoEngine<T extends DemoEngine>(engine: T): T {
      return {
        ...engine,
        analyze: (...args: Parameters<DemoEngine["analyze"]>) => whileMakingVideo(() => engine.analyze(...args)),
        render: (...args: Parameters<DemoEngine["render"]>) => whileMakingVideo(() => engine.render(...args)),
      };
    },
  };
}
