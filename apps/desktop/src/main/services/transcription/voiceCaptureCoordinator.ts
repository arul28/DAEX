import {
  BrowserWindow,
  ipcMain,
  Menu,
  nativeImage,
  Tray,
  type IpcMainEvent,
  type NativeImage,
  type WebContents,
} from "electron";
import { BRAND } from "../../../shared/brand";
import { IPC } from "../../../shared/ipc";
import {
  formatVoiceCaptureTimer,
  parseVoiceCaptureControlMessage,
  parseVoiceCaptureId,
  parseVoiceCaptureState,
  voiceCaptureStatesEqual,
  type VoiceCaptureControlAction,
  type VoiceCaptureControlMessage,
  type VoiceCapturePhase,
  type VoiceCaptureState,
} from "../../../shared/voiceCapture";
import {
  createTrustedIpcHandle,
  isTrustedAdeRendererSender,
  isTrustedAdeRendererUrl,
} from "../ipc/trustedRendererSender";
import type { Logger } from "../logging/logger";

export type VoiceCaptureOwnerHandle = {
  webContentsId: number;
  isAlive: () => boolean;
  sendControl: (message: VoiceCaptureControlMessage) => void;
  focusWindow: () => void;
  watchLoss: (onLost: (reason: string) => void) => () => void;
};

export type VoiceCaptureMenuBarController = {
  sync: (state: VoiceCaptureState | null) => void;
  dispose: () => void;
};

export type VoiceCaptureCoordinator = {
  claim: (id: unknown, owner: VoiceCaptureOwnerHandle) => boolean;
  update: (senderWebContentsId: number, rawState: unknown) => void;
  control: (rawMessage: unknown) => void;
  getState: () => VoiceCaptureState | null;
  dispose: () => void;
};

export type VoiceCaptureCoordinatorDeps = {
  broadcastState: (state: VoiceCaptureState | null) => void;
  createMenuBar?: (
    onControl: (id: string, action: VoiceCaptureControlAction) => void,
  ) => VoiceCaptureMenuBarController;
  logger?: Pick<Logger, "info" | "warn">;
};

type ActiveCaptureEntry = {
  id: string;
  owner: VoiceCaptureOwnerHandle;
  state: VoiceCaptureState;
  unwatch: () => void;
};

function isControlActionAllowed(
  phase: VoiceCapturePhase,
  action: VoiceCaptureControlAction,
): boolean {
  if (action === "focus" || action === "cancel") return true;
  if (action === "finish") return phase === "recording";
  return false;
}

/**
 * Coordinates single-owner voice dictation state and remote controls across all
 * desktop windows. Microphone capture, audio buffers, and preview transcription
 * remain strictly local to the originating renderer; this service only tracks
 * ownership, broadcasts the minimal 4-field `VoiceCaptureState`, enforces phase
 * and capture-id guards on controls, and drives the temporary macOS menu bar item.
 */
export function createVoiceCaptureCoordinator(
  deps: VoiceCaptureCoordinatorDeps,
): VoiceCaptureCoordinator {
  let active: ActiveCaptureEntry | null = null;
  let disposed = false;

  const releaseActive = (
    reason: string,
    options?: { silent?: boolean; keepMenuBar?: boolean },
  ): void => {
    if (!active) return;
    const prev = active;
    active = null;
    try {
      prev.unwatch();
    } catch {
      // Owner listeners may already be torn down during window close / exit.
    }
    if (!options?.keepMenuBar) {
      menuBar?.sync(null);
    }
    deps.logger?.info("voice_capture.released", {
      captureId: prev.id,
      ownerWebContentsId: prev.owner.webContentsId,
      reason,
    });
    if (!options?.silent) {
      deps.broadcastState(null);
    }
  };

  const control = (rawMessage: unknown): void => {
    if (disposed) return;
    const parsed = parseVoiceCaptureControlMessage(rawMessage);
    if (!parsed) return;
    if (!active || active.id !== parsed.id) return;
    if (!active.owner.isAlive()) {
      releaseActive("owner-dead");
      return;
    }
    if (!isControlActionAllowed(active.state.phase, parsed.action)) return;

    const target = active;
    if (parsed.action === "focus") {
      try {
        target.owner.focusWindow();
      } catch {
        // Focusing is best-effort; still forward control if the owner is alive.
      }
    }
    try {
      target.owner.sendControl(parsed);
    } catch {
      // Handled by the liveness check below.
    }
    if (active === target && !target.owner.isAlive()) {
      releaseActive("owner-dead");
    }
  };

  const menuBar = deps.createMenuBar?.((id, action) => {
    control({ id, action });
  });

  const claim = (rawId: unknown, owner: VoiceCaptureOwnerHandle): boolean => {
    if (disposed) return false;
    const captureId = parseVoiceCaptureId(rawId);
    if (!captureId) return false;
    if (!owner.isAlive()) return false;

    if (active) {
      if (!active.owner.isAlive()) {
        releaseActive("owner-dead");
      } else if (active.owner.webContentsId === owner.webContentsId) {
        if (active.id === captureId) return true;
        // Same window replaced an earlier capture (e.g. cancelled mid-start and
        // immediately restarted before its prior claim settled). Replace silently
        // so the new starting broadcast supersedes it without a null flicker.
        releaseActive("owner-superseded", { silent: true, keepMenuBar: true });
      } else {
        return false;
      }
    }

    const initialState: VoiceCaptureState = {
      id: captureId,
      phase: "starting",
      startedAt: 0,
      silent: false,
    };
    const entry: ActiveCaptureEntry = {
      id: captureId,
      owner,
      state: initialState,
      unwatch: () => {},
    };
    active = entry;
    entry.unwatch = owner.watchLoss((reason) => {
      if (active === entry) {
        releaseActive(reason);
      }
    });

    if (!owner.isAlive()) {
      if (active === entry) releaseActive("owner-dead");
      return false;
    }

    deps.logger?.info("voice_capture.claimed", {
      captureId,
      ownerWebContentsId: owner.webContentsId,
    });
    menuBar?.sync({ ...initialState });
    deps.broadcastState({ ...initialState });
    return true;
  };

  const update = (senderWebContentsId: number, rawState: unknown): void => {
    if (disposed || !active) return;
    if (!active.owner.isAlive()) {
      releaseActive("owner-dead");
      return;
    }
    if (active.owner.webContentsId !== senderWebContentsId) return;

    if (rawState === null) {
      releaseActive("owner-cleared");
      return;
    }

    const next = parseVoiceCaptureState(rawState);
    if (!next || next.id !== active.id) return;
    if (voiceCaptureStatesEqual(active.state, next)) return;

    active.state = next;
    menuBar?.sync({ ...next });
    deps.broadcastState({ ...next });
  };

  const getState = (): VoiceCaptureState | null => {
    if (disposed || !active) return null;
    if (!active.owner.isAlive()) {
      releaseActive("owner-dead");
      return null;
    }
    return { ...active.state };
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    releaseActive("coordinator-disposed", { silent: true });
    menuBar?.dispose();
  };

  return {
    claim,
    update,
    control,
    getState,
    dispose,
  };
}

// ── Temporary macOS recording menu bar item ──────────────────────────────────

type VoiceCaptureTrayIconVariant = "recording" | "pending";

// Electron accepts premultiplied BGRA directly. Keep both variants at
// Retina resolution so the system can scale the same 16-point status item.
const cachedIcons = new Map<VoiceCaptureTrayIconVariant, NativeImage>();

function defaultResolveIcon(variant: VoiceCaptureTrayIconVariant): NativeImage {
  const cached = cachedIcons.get(variant);
  if (cached) return cached;
  const size = 32;
  const bitmap = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const distance = Math.hypot(x - 15.5, y - 15.5);
      const alpha = Math.max(0, Math.min(1, 8.5 - distance)) * (variant === "recording" ? 1 : 0.55);
      const offset = (y * size + x) * 4;
      bitmap[offset] = bitmap[offset + 1] = 68 * alpha;
      bitmap[offset + 2] = 239 * alpha;
      bitmap[offset + 3] = 255 * alpha;
    }
  }
  const image = nativeImage.createFromBitmap(bitmap, { width: size, height: size, scaleFactor: 2 });
  cachedIcons.set(variant, image);
  return image;
}

// A status item exists only for the life of the capture. Only the title
// ticks. Menus bind to a specific capture id so a stale click is harmless.
function createMacVoiceCaptureMenuBar(
  logger: Logger,
  onControl: (id: string, action: VoiceCaptureControlAction) => void,
): VoiceCaptureMenuBarController {
  let tray: Tray | null = null;
  let timer: NodeJS.Timeout | undefined;

  function dispose() {
    clearInterval(timer);
    if (tray && !tray.isDestroyed()) tray.destroy();
    tray = null;
  }

  function sync(state: VoiceCaptureState | null) {
    clearInterval(timer);
    if (!state) return dispose();
    const { id, phase, silent, startedAt } = state;
    const recording = phase === "recording";
    const label = recording
      ? (silent ? "Recording · No audio detected" : "Recording")
      : phase === "starting" ? "Starting…" : "Finishing…";
    const status = BRAND.NAME + " — " + label;
    function refreshTitle() {
      if (!tray || tray.isDestroyed()) return;
      tray.setTitle(recording ? formatVoiceCaptureTimer(startedAt) : label, { fontType: "monospacedDigit" });
    }
    try {
      const image = defaultResolveIcon(recording ? "recording" : "pending");
      if (!tray || tray.isDestroyed()) tray = new Tray(image);
      else tray.setImage(image);
      tray.setToolTip(status);
      tray.setContextMenu(Menu.buildFromTemplate([
        { label: status, enabled: false },
        { type: "separator" },
        { label: "Return to draft", click: () => onControl(id, "focus") },
        { label: "Done", enabled: recording, click: () => onControl(id, "finish") },
        { label: "Cancel", click: () => onControl(id, "cancel") },
      ]));
      refreshTitle();
      if (recording) {
        timer = setInterval(refreshTitle, 1_000);
        timer.unref();
      }
    } catch (error) {
      logger.warn("voice_capture.menu_bar_failed", { message: String(error) });
      // A missing status item must never block the in-app controls.
      dispose();
    }
  }
  return { sync, dispose };
}

// ── Electron IPC wiring ──────────────────────────────────────────────────────

function createOwnerHandle(
  sender: WebContents,
  focusWindow: (win: BrowserWindow) => void,
): VoiceCaptureOwnerHandle {
  const webContentsId = sender.id;
  const isAlive = (): boolean => {
    if (sender.isDestroyed()) return false;
    const win = BrowserWindow.fromWebContents(sender);
    return Boolean(win && !win.isDestroyed());
  };

  return {
    webContentsId,
    isAlive,
    sendControl: (message) => {
      if (sender.isDestroyed()) return;
      sender.send(IPC.transcriptionCaptureControl, message);
    },
    focusWindow: () => {
      if (sender.isDestroyed()) return;
      const win = BrowserWindow.fromWebContents(sender);
      if (!win || win.isDestroyed()) return;
      focusWindow(win);
    },
    watchLoss: (onLost) => {
      let fired = false;
      const win = sender.isDestroyed() ? null : BrowserWindow.fromWebContents(sender);

      const cleanup = (): void => {
        if (!sender.isDestroyed()) {
          sender.removeListener("destroyed", onDestroyed);
          sender.removeListener("render-process-gone", onRenderProcessGone);
          sender.removeListener("did-start-navigation", onDidStartNavigation);
        }
        if (win && !win.isDestroyed()) {
          win.removeListener("closed", onWindowClosed);
        }
      };

      const trigger = (reason: string): void => {
        if (fired) return;
        fired = true;
        cleanup();
        onLost(reason);
      };

      const onDestroyed = (): void => trigger("webcontents-destroyed");
      const onRenderProcessGone = (): void => trigger("render-process-gone");
      const onWindowClosed = (): void => trigger("window-closed");
      const onDidStartNavigation = (
        details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>,
      ): void => {
        if (details.isMainFrame && !details.isSameDocument) {
          trigger("main-frame-navigation");
        }
      };

      if (!sender.isDestroyed()) {
        sender.once("destroyed", onDestroyed);
        sender.on("render-process-gone", onRenderProcessGone);
        sender.on("did-start-navigation", onDidStartNavigation);
      }
      if (win && !win.isDestroyed()) {
        win.once("closed", onWindowClosed);
      }

      return cleanup;
    },
  };
}

export function registerVoiceCaptureIpc(args: {
  logger: Logger;
  windows: () => BrowserWindow[];
  removeModel: () => Promise<void>;
  focusWindow: (win: BrowserWindow) => void;
  /** The microphone opened for dictation, or closed again. */
  onRecording?: (on: boolean) => void;
}): {
  getState: () => VoiceCaptureState | null;
  dispose: () => void;
} {
  const handle = createTrustedIpcHandle(args.logger);
  const broadcastState = (state: VoiceCaptureState | null): void => {
    args.onRecording?.(state?.phase === "starting" || state?.phase === "recording");
    for (const win of args.windows()) {
      if (win.isDestroyed() || win.webContents.isDestroyed()) continue;
      try {
        if (!isTrustedAdeRendererUrl(win.webContents.getURL())) continue;
        win.webContents.send(IPC.transcriptionCaptureState, state);
      } catch {
        // Closing window; ignore.
      }
    }
  };

  const coordinator = createVoiceCaptureCoordinator({
    broadcastState,
    createMenuBar: process.platform === "darwin" ? (onControl) => createMacVoiceCaptureMenuBar(args.logger, onControl) : undefined,
    logger: args.logger,
  });

  // Capture spans windows, including time spent recording before the first
  // transcription reaches the worker. Keep capture and uninstall exclusive.
  let removingModel = false;
  handle(IPC.transcriptionRemoveModel, async () => {
    if (coordinator.getState()) throw new Error("Finish dictation before removing the speech model.");
    if (removingModel) throw new Error("The speech model is already being removed.");
    removingModel = true;
    try {
      await args.removeModel();
    } finally {
      removingModel = false;
    }
  });

  handle(IPC.transcriptionCaptureClaim, (event, rawId: unknown): boolean =>
    !removingModel && coordinator.claim(rawId, createOwnerHandle(event.sender, args.focusWindow)),
  );

  handle(IPC.transcriptionCaptureGetState, (): VoiceCaptureState | null =>
    coordinator.getState(),
  );

  const onUpdate = (event: IpcMainEvent, rawState: unknown): void => {
    if (!isTrustedAdeRendererSender(event)) return;
    coordinator.update(event.sender.id, rawState);
  };

  const onControlRequest = (event: IpcMainEvent, rawMessage: unknown): void => {
    if (!isTrustedAdeRendererSender(event)) return;
    coordinator.control(rawMessage);
  };

  ipcMain.on(IPC.transcriptionCaptureUpdate, onUpdate);
  ipcMain.on(IPC.transcriptionCaptureControlRequest, onControlRequest);

  return {
    getState: coordinator.getState,
    dispose: () => {
      ipcMain.removeHandler(IPC.transcriptionRemoveModel);
      ipcMain.removeHandler(IPC.transcriptionCaptureClaim);
      ipcMain.removeHandler(IPC.transcriptionCaptureGetState);
      ipcMain.removeListener(IPC.transcriptionCaptureUpdate, onUpdate);
      ipcMain.removeListener(IPC.transcriptionCaptureControlRequest, onControlRequest);
      coordinator.dispose();
    },
  };
}
