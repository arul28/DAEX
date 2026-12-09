import type { ProjectWidgetType } from "./projectDashboardLayout";

/**
 * The new-chat page's adoption facts (`docs/logging.md`): which layout a
 * project's page uses and which widgets get added. Emitted from the renderer,
 * like the home page's `widget_added`, because the layout lives in this
 * window's storage and has no durable backend mutation.
 *
 * Coarse and closed: the layout or the widget type, nothing else. Never a
 * project, machine, lane, PR, or a widget's settings. A per-value 24-hour
 * deduplication key holds this to at most 3 layout and 14 widget events per
 * installation per UTC day, inside the existing `ade_feature_used` limits and
 * the shared 200-event ceiling. No ceiling was raised.
 */
const DAY_MS = 24 * 60 * 60_000;

function capture(action: "project_page_layout" | "project_widget_added", outcome: string): void {
  void window.ade?.analytics?.capture({
    event: "ade_feature_used",
    properties: { feature: "work", action, outcome, source: "renderer_route" },
    dedupeKey: `${action}:${outcome}`,
    minimumIntervalMs: DAY_MS,
  }).catch(() => undefined);
}

/** A project's new-chat page was set to Focus, or to widgets with the prompt box on top or at the bottom. */
export function captureProjectPageLayout(layout: "focus" | "top" | "bottom"): void {
  capture("project_page_layout", `layout_${layout}`);
}

/** A widget was added to a project's new-chat page. */
export function captureProjectWidgetAdded(type: ProjectWidgetType): void {
  capture("project_widget_added", `pw_${type.replace(/-/g, "_")}`);
}
