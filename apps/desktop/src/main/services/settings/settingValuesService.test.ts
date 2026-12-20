import path from "node:path";
import { describe, expect, it } from "vitest";
import { createDesktopSettingsBridgeClient } from "../../../../../ade-cli/src/services/builtInBrowser/desktopSettingsBridgeClient";
import { createBuiltInBrowserSettingsController } from "../builtInBrowser/builtInBrowserSettings";
import { createSettingValuesService, type SettingValuesDeps } from "./settingValuesService";
import { createDesktopAppSettings } from "./desktopAppSettings";
import { BUILT_IN_BROWSER_SETTINGS_DEFAULTS } from "../../../shared/types/builtInBrowser";

describe("machine settings across desktop connections", () => {
  it("persists headless choices and resets across a missing bridge, without granting UI or approval access", async () => {
    const headless = createSettingValuesService({ app: null } as SettingValuesDeps);
    const app = createDesktopSettingsBridgeClient({ socketPath: path.join(process.env.ADE_HOME!, "missing.sock") });
    const disconnected = createSettingValuesService({ app } as SettingValuesDeps);
    const approval = { by: "person" } as const;
    try {
      for (const [id, value, fallback] of [
        ["general.auto-updates", false, true],
        ["general.auto-updates.idle", false, true],
        ["general.browser-settings", 7, BUILT_IN_BROWSER_SETTINGS_DEFAULTS.tabLimit],
        ["general.browser-settings.search", "bing", BUILT_IN_BROWSER_SETTINGS_DEFAULTS.searchEngine],
        ["general.browser-settings.downloads", process.env.ADE_HOME!, null],
      ] as const) {
        await headless.set({ id, value, approval });
        expect((await disconnected.get({ id })).value).toBe(value);
        await disconnected.reset({ id, approval });
        expect((await headless.get({ id })).value).toBe(fallback);
      }
      await expect(headless.set({ id: "general.auto-updates", value: false })).rejects.toThrow(/Only the person/);
      await expect(headless.get({ id: "notifications.notch" })).rejects.toThrow(/only applies when/);
      await expect(disconnected.set({ id: "notifications.notch", value: false })).rejects.toThrow(/only applies when/);
    } finally {
      app.dispose();
    }
  });

  it("hydrates the desktop and mirrors live UI writes while preserving desktop validation", async () => {
    const id = "general.browser-settings";
    const headless = createSettingValuesService({ app: null } as SettingValuesDeps);
    await headless.set({ id, value: 8 });
    const browser = createBuiltInBrowserSettingsController({ store: { read: () => ({ tabLimit: 3 }), write() {} } });
    const app = createDesktopAppSettings({
      browser: { getBrowserSettings: browser.get, updateBrowserSettings: browser.update },
      updates: () => null, quit: () => null, quickPrompt: () => null, notch: () => null,
    });
    const live = createSettingValuesService({ app } as SettingValuesDeps);
    expect((await live.get({ id })).value).toBe(8);
    await browser.update({ tabLimit: 9 });
    expect((await headless.get({ id })).value).toBe(9);
    await live.set({ id, value: 12 });
    expect(browser.get().tabLimit).toBe(12);
    expect((await headless.get({ id })).value).toBe(12);
    await expect(live.set({ id: "general.browser-settings.downloads", value: "relative", approval: { by: "person" } })).rejects.toThrow(/absolute path/);
  });
});
