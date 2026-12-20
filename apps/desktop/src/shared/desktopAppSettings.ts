/**
 * Machine preferences shared with the desktop and settings that require its UI.
 *
 * Never add one that decides what agents may do in the browser: those are the
 * person's alone, and this socket answers any process that runs as them.
 */
import { BRAND } from "./brand";
import { AdeExpectedError } from "./expectedError";

export class DesktopSettingsDisconnected extends AdeExpectedError {
  constructor() {
    super(`This setting only applies when the ${BRAND.NAME} desktop app is running.`, "environment");
  }
}

export const BRAIN_OWNED_APP_SETTINGS = [
  "browser.tabLimit",
  "browser.downloadDir",
  "browser.searchEngine",
  "updates.automatic",
  "updates.onlyWhenIdle",
] as const;
export type BrainOwnedAppSetting = (typeof BRAIN_OWNED_APP_SETTINGS)[number];

export function isBrainOwnedAppSetting(value: unknown): value is BrainOwnedAppSetting {
  return (BRAIN_OWNED_APP_SETTINGS as readonly unknown[]).includes(value);
}

export const ELECTRON_ONLY_APP_SETTINGS = [
  "quit.ask",
  "quickPrompt.enabled",
  "quickPrompt.key",
  "notch.peeks",
  "notch.needsYou",
  "notch.done",
  "notch.failed",
  "notch.settled",
  "notch.seconds",
  "notch.sound",
  "notch.quickPrompt",
] as const;
export const DESKTOP_APP_SETTINGS = [...BRAIN_OWNED_APP_SETTINGS, ...ELECTRON_ONLY_APP_SETTINGS] as const;
export type DesktopAppSetting = (typeof DESKTOP_APP_SETTINGS)[number];
export type DesktopAppSettingValue = string | number | boolean | null;

export function isDesktopAppSetting(value: unknown): value is DesktopAppSetting {
  return (DESKTOP_APP_SETTINGS as readonly unknown[]).includes(value);
}

export type DesktopAppSettingsPort = {
  /** The brain resolves its own home even while the bridge is disconnected. */
  machineAdeDir?(): string;
  desktopStatePath?(): string | null;
  get(setting: DesktopAppSetting): Promise<DesktopAppSettingValue>;
  /** `undefined` puts the default back. */
  set(setting: DesktopAppSetting, value: DesktopAppSettingValue | undefined): Promise<void>;
};
