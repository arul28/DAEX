import type { HomeWidgetType } from "./homeLayout";

/**
 * The dev home's adoption facts (`docs/logging.md`): which machine-level top
 * tab an installation opens, which home widgets it adds, and where prompts
 * sent from the Home prompt box go. Emitted from the renderer, like the Work
 * tools pane's `tool_opened`, because none has a durable backend mutation of
 * its own: the tab strip, the layout and the handoff live in this window.
 *
 * Coarse and closed: the tab, widget type or destination kind and nothing
 * else. Never a URL, a tab, a song, a layout, a preset name, a widget's
 * settings, a prompt, a project or a computer. A per-value
 * 24-hour deduplication key holds this to at most one accepted event per tab,
 * per widget type and per prompt destination per installation per UTC day
 * (19 in all), inside the existing `ade_feature_used` 140-per-day / 30-per-minute limits and the
 * shared 200-event ceiling. No ceiling was raised.
 */
const DAY_MS = 24 * 60 * 60_000;

function capture(action: "tab_opened" | "widget_added" | "prompt_sent", outcome: string): void {
  void window.ade?.analytics?.capture({
    event: "ade_feature_used",
    properties: { feature: "home", action, outcome, source: "renderer_route" },
    dedupeKey: `home_${action}:${outcome}`,
    minimumIntervalMs: DAY_MS,
  }).catch(() => undefined);
}

/** The Browser or Music top tab joined the tab strip. */
export function captureHomeTabOpened(tab: "browser" | "music"): void {
  capture("tab_opened", `tab_${tab}`);
}

/** A widget was added to the home page. */
export function captureHomeWidgetAdded(type: HomeWidgetType): void {
  capture("widget_added", `widget_${type.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)}`);
}

/**
 * A prompt left the Home prompt box for a chat, by where it went. At most one
 * event per destination kind per installation per UTC day (4 in all).
 */
export function captureHomePromptSent(destination: "local" | "remote" | "cloud" | "personal"): void {
  capture("prompt_sent", `dest_${destination}`);
}
