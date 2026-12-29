/**
 * The IPC for the ADE Cloud iPhone's live view (`cloudPhoneViewHost.ts`).
 *
 * Desktop-only: the page that shows the phone lives in this main process, so
 * there is no runtime action and no pin. The renderer that opened a view is the
 * only one its frames go to and the only one that may drive it; every handler
 * refuses a sender that is not DAEX's own renderer.
 */

import { ipcMain } from "electron";

import { IPC } from "../../../shared/ipc";
import type {
  CloudPhoneViewBounds,
  CloudPhoneViewInputArgs,
  CloudPhoneViewInputPhase,
  CloudPhoneViewOpenArgs,
  CloudPhoneViewOpenResult,
  CloudPhoneViewScrollArgs,
} from "../../../shared/types/cloudPhoneView";
import { isTrustedAdeRendererSenderOrWarn } from "../ipc/trustedRendererSender";
import type { Logger } from "../logging/logger";
import { cloudPhonePagesForgotten } from "./cloudPhoneNomacSurface";
import { createCloudPhoneViewHost, type CloudPhoneViewHost } from "./cloudPhoneViewHost";
import { BRAND } from "../../../shared/brand";
import { isRecord } from "../../../shared/guards";

let host: CloudPhoneViewHost | null = null;

function readViewId(value: unknown): string {
  return typeof value === "string" && value.length > 0 && value.length <= 128 ? value : "";
}

function isInputPhase(value: unknown): value is CloudPhoneViewInputPhase {
  return value === "begin" || value === "move" || value === "end";
}

function readOpenArgs(value: unknown): CloudPhoneViewOpenArgs {
  if (!isRecord(value)) throw new Error("A phone view needs its link and its device type.");
  const url = typeof value.url === "string" ? value.url : "";
  const deviceFamily = value.deviceFamily;
  const surface = value.surface;
  if (!url || (deviceFamily !== "iphone" && deviceFamily !== "ipad") || (surface !== "native" && surface !== "texture")) {
    throw new Error("A phone view needs its link and its device type.");
  }
  const points = isRecord(value.pointSize) ? value.pointSize : null;
  const pointSize = points && typeof points.width === "number" && typeof points.height === "number"
    ? { width: points.width, height: points.height }
    : undefined;
  return { url, surface, deviceFamily, ...(pointSize ? { pointSize } : {}) };
}

function readInputArgs(value: unknown): CloudPhoneViewInputArgs | null {
  if (!isRecord(value)) return null;
  const viewId = readViewId(value.viewId);
  const phase = value.phase;
  const x = value.x;
  const y = value.y;
  if (!viewId || !isInputPhase(phase) || typeof x !== "number" || typeof y !== "number") return null;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { viewId, phase, x, y };
}

function readScrollArgs(value: unknown): CloudPhoneViewScrollArgs | null {
  if (!isRecord(value)) return null;
  const viewId = readViewId(value.viewId);
  const { x, y, deltaX, deltaY } = value;
  if (!viewId) return null;
  if (typeof x !== "number" || typeof y !== "number" || typeof deltaX !== "number" || typeof deltaY !== "number") {
    return null;
  }
  if (![x, y, deltaX, deltaY].every((number) => Number.isFinite(number))) return null;
  return { viewId, x, y, deltaX, deltaY };
}

function readBounds(value: unknown): CloudPhoneViewBounds | null {
  if (!isRecord(value)) return null;
  const { x, y, width, height, visible } = value;
  if (typeof x !== "number" || typeof y !== "number" || typeof width !== "number" || typeof height !== "number") return null;
  if (![x, y, width, height].every((number) => Number.isFinite(number))) return null;
  return { x, y, width, height, visible: visible === true };
}

/** App quit (`main.ts`): an offscreen page does not close with the window that asked for it. */
export function closeAllCloudPhoneViews(): void {
  host?.closeAll();
}

export function registerCloudPhoneViewIpc(args: { logger: Logger }): void {
  const { logger } = args;
  const viewHost = (host ??= createCloudPhoneViewHost({ logger }));

  /** The view this call is about, when the caller may touch it. */
  const ownView = (event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent, channel: string, raw: unknown): string | null => {
    if (!isTrustedAdeRendererSenderOrWarn(event as Electron.IpcMainInvokeEvent, logger, channel) || !isRecord(raw)) return null;
    const viewId = readViewId(raw.viewId);
    return viewId && viewHost.owns(event.sender, viewId) ? viewId : null;
  };

  ipcMain.handle(IPC.cloudPhoneViewOpen, async (event, raw: unknown): Promise<CloudPhoneViewOpenResult> => {
    if (!isTrustedAdeRendererSenderOrWarn(event, logger, IPC.cloudPhoneViewOpen)) {
      throw new Error(`${BRAND.NAME} can't do that from here.`);
    }
    const openArgs = readOpenArgs(raw);
    await cloudPhonePagesForgotten();
    // The page that asked may have reloaded meanwhile, and its view would have nobody to close it.
    if (event.sender.isDestroyed() || !event.senderFrame || event.senderFrame.detached) throw new Error("That window is gone.");
    return viewHost.open({ ...openArgs, sender: event.sender });
  });

  ipcMain.handle(IPC.cloudPhoneViewClose, (event, raw: unknown) => {
    const viewId = ownView(event, IPC.cloudPhoneViewClose, raw);
    if (viewId) viewHost.close({ viewId });
  });

  // High-frequency input: fire-and-forget (`ipcRenderer.send`), never a
  // round trip that could stall the 3D surface's pointer stream.
  ipcMain.on(IPC.cloudPhoneViewInput, (event, raw: unknown) => {
    const input = ownView(event, IPC.cloudPhoneViewInput, raw) && readInputArgs(raw);
    if (input) viewHost.input(input);
  });

  ipcMain.on(IPC.cloudPhoneViewScroll, (event, raw: unknown) => {
    const scroll = ownView(event, IPC.cloudPhoneViewScroll, raw) && readScrollArgs(raw);
    if (scroll) viewHost.scroll(scroll);
  });

  ipcMain.on(IPC.cloudPhoneViewKey, (event, raw: unknown) => {
    const viewId = ownView(event, IPC.cloudPhoneViewKey, raw);
    const key = isRecord(raw) && typeof raw.key === "string" && raw.key.length <= 32 ? raw.key : "";
    if (viewId && key) viewHost.key({ viewId, key });
  });

  ipcMain.handle(IPC.cloudPhoneViewHome, (event, raw: unknown) => {
    const viewId = ownView(event, IPC.cloudPhoneViewHome, raw);
    if (viewId) viewHost.home({ viewId });
  });

  ipcMain.handle(IPC.cloudPhoneViewSetHidden, (event, raw: unknown) => {
    const viewId = ownView(event, IPC.cloudPhoneViewSetHidden, raw);
    if (viewId && isRecord(raw) && typeof raw.hidden === "boolean") viewHost.setHidden({ viewId, hidden: raw.hidden });
  });

  ipcMain.handle(IPC.cloudPhoneViewSetBounds, (event, raw: unknown) => {
    const viewId = ownView(event, IPC.cloudPhoneViewSetBounds, raw);
    const bounds = isRecord(raw) ? readBounds(raw.bounds) : null;
    if (viewId && bounds) viewHost.setBounds({ viewId, bounds });
  });

  ipcMain.handle(IPC.cloudPhoneViewStill, async (event, raw: unknown): Promise<string | null> => {
    const viewId = ownView(event, IPC.cloudPhoneViewStill, raw);
    return viewId ? await viewHost.still({ viewId }) : null;
  });
}
