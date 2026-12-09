import { Component, lazy, memo, Suspense, type ComponentType, type ErrorInfo, type LazyExoticComponent, type ReactNode } from "react";
import type { ProjectWidgetType } from "./projectDashboardLayout";
import { captureError } from "../../../shared/sentry/capture";
import { PROJECT_WIDGET_CATALOG } from "./projectWidgetCatalog";
import { ProjectWidgetCard, type ProjectWidgetProps } from "./widgets/ProjectWidgetCard";

/**
 * The 14 project widgets, each group its own chunk, so Focus (the default)
 * loads no widget code.
 */

type LazyProjectWidget = LazyExoticComponent<ComponentType<ProjectWidgetProps>>;

const LAZY_PROJECT_WIDGETS: Record<ProjectWidgetType, LazyProjectWidget> = {
  lanes: lazy(() => import("./widgets/CodeWidgets").then((m) => ({ default: m.LanesWidget }))),
  issues: lazy(() => import("./widgets/CodeWidgets").then((m) => ({ default: m.IssuesWidget }))),
  "working-now": lazy(() => import("./widgets/CodeWidgets").then((m) => ({ default: m.WorkingNowWidget }))),
  "needs-review": lazy(() => import("./widgets/ReviewCiWidgets").then((m) => ({ default: m.NeedsReviewWidget }))),
  "pull-requests": lazy(() => import("./widgets/ReviewCiWidgets").then((m) => ({ default: m.PullRequestsWidget }))),
  "ci-health": lazy(() => import("./widgets/ReviewCiWidgets").then((m) => ({ default: m.CiHealthWidget }))),
  scouts: lazy(() => import("./widgets/OpsWidgets").then((m) => ({ default: m.ScoutsWidget }))),
  "running-here": lazy(() => import("./widgets/OpsWidgets").then((m) => ({ default: m.RunningHereWidget }))),
  "latest-proof": lazy(() => import("./widgets/OpsWidgets").then((m) => ({ default: m.LatestProofWidget }))),
  "machine-health": lazy(() => import("./widgets/OpsWidgets").then((m) => ({ default: m.MachineHealthWidget }))),
  "activity-usage": lazy(() => import("./widgets/InsightWidgets").then((m) => ({ default: m.ActivityUsageWidget }))),
  "shipped-week": lazy(() => import("./widgets/InsightWidgets").then((m) => ({ default: m.ShippedWeekWidget }))),
  feed: lazy(() => import("./widgets/InsightWidgets").then((m) => ({ default: m.FeedWidget }))),
  contributions: lazy(() => import("./widgets/InsightWidgets").then((m) => ({ default: m.ContributionsWidget }))),
};

class ProjectWidgetErrorBoundary extends Component<{ item: ProjectWidgetProps["item"]; children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  componentDidCatch(error: Error, info: ErrorInfo) {
    captureError(error, {
      tags: { surface: "project-dashboard", widget: this.props.item.type },
      fingerprint: ["project-dashboard", "widget-crashed", this.props.item.type],
      extra: { componentStack: info.componentStack },
      handled: true,
    });
  }
  render() {
    if (!this.state.error) return this.props.children;
    const meta = PROJECT_WIDGET_CATALOG[this.props.item.type];
    // A widget's code that failed to load stays failed in React's lazy cache:
    // only reloading the window fetches it again.
    const chunkFailed = /dynamically imported module|Importing a module script failed|ChunkLoadError|Failed to fetch/i.test(this.state.error.message);
    return (
      <ProjectWidgetCard icon={meta.icon} title={meta.title}>
        <div className="pd-empty">
          <span>This widget stopped working. </span>
          <button
            type="button"
            className="kit-btn kit-btn-ghost"
            data-size="xs"
            onClick={() => (chunkFailed ? window.location.reload() : this.setState({ error: null }))}
          >
            {chunkFailed ? "Reload" : "Try again"}
          </button>
        </div>
      </ProjectWidgetCard>
    );
  }
}

function WidgetSkeleton({ item }: { item: ProjectWidgetProps["item"] }) {
  const meta = PROJECT_WIDGET_CATALOG[item.type];
  return (
    <ProjectWidgetCard icon={meta.icon} title={meta.title}>
      <div className="pd-empty" />
    </ProjectWidgetCard>
  );
}

export const ProjectWidgetRenderer = memo(function ProjectWidgetRenderer({ item, expanded }: ProjectWidgetProps) {
  const Widget = LAZY_PROJECT_WIDGETS[item.type];
  return (
    <ProjectWidgetErrorBoundary item={item}>
      <Suspense fallback={<WidgetSkeleton item={item} />}>
        <Widget item={item} expanded={expanded} />
      </Suspense>
    </ProjectWidgetErrorBoundary>
  );
});
