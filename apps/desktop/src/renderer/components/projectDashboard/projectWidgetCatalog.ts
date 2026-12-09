import {
  Camera,
  ChartBar,
  CheckCircle,
  ClockCounterClockwise,
  Cpu,
  Eye,
  GitBranch,
  GitPullRequest,
  ListChecks,
  Pulse,
  Robot,
  RocketLaunch,
  SquaresFour,
  TerminalWindow,
  type Icon,
} from "@phosphor-icons/react";
import type { HomeSizeClass, WidgetShape } from "../home/homeGridPack";
import type { ProjectWidgetType } from "./projectDashboardLayout";

/**
 * The project page's widgets. Apart from the Home catalog
 * (`components/home/homeWidgetCatalog.ts`), which stays unchanged: seven are
 * project versions of Home widgets, seven exist only for one project.
 *
 * Each widget gives the Home grid its shape (`homeGridPack.ts`): the spans
 * its sizes take and how tall its content needs to be. The grid packs with
 * these, so the page has even rows and no gaps.
 */

export type ProjectWidgetCategory = "code" | "reviews" | "ops" | "insights";

export const PROJECT_WIDGET_CATEGORIES: ReadonlyArray<{ id: ProjectWidgetCategory; label: string }> = [
  { id: "code", label: "Code and work" },
  { id: "reviews", label: "Reviews and checks" },
  { id: "ops", label: "Machines and scouts" },
  { id: "insights", label: "Activity" },
];

/** The words people see for the Home grid's size classes. */
export const SIZE_LABEL: Record<HomeSizeClass, string> = { compact: "Small", regular: "Medium", large: "Large" };

export type DataDomain = "lanes" | "chats" | "prs" | "issues" | "ci" | "scouts" | "running" | "proof" | "usage" | "machines" | "feed";

export type ProjectWidgetMeta = WidgetShape & {
  type: ProjectWidgetType;
  title: string;
  description: string;
  category: ProjectWidgetCategory;
  icon: Icon;
  /** Data the widget reads; a domain no widget on the page needs is never fetched. */
  dataDomains: readonly DataDomain[];
};

/** A list: one cell small, two cells tall at Medium, a 2×2 block at Large. Grows into spare room. */
const LIST: WidgetShape = {
  classes: { compact: { w: 1, h: 1 }, regular: { w: 1, h: 2 }, large: { w: 2, h: 2 } },
  minHeight: { compact: 190, regular: 260, large: 260 },
  idealHeight: { compact: 320, regular: 480, large: 480 },
  maxHeight: { compact: 520, regular: 760, large: 760 },
  grow: true,
};

/** A strip or chart that reads best wide: one cell small, two cells wide at Medium. */
const WIDE: WidgetShape = {
  classes: { compact: { w: 1, h: 1 }, regular: { w: 2, h: 1 }, large: { w: 2, h: 2 } },
  minHeight: { compact: 190, regular: 190, large: 300 },
  idealHeight: { compact: 280, regular: 260, large: 440 },
  maxHeight: { compact: 480, regular: 480, large: 640 },
  grow: true,
};

/** A summary card: small or wide, no taller. */
const SUMMARY: WidgetShape = {
  classes: { compact: { w: 1, h: 1 }, regular: { w: 2, h: 1 } },
  minHeight: { compact: 200, regular: 200 },
  idealHeight: { compact: 230, regular: 230 },
  maxHeight: { compact: 420, regular: 420 },
  grow: false,
};

function widget(
  type: ProjectWidgetType,
  shape: WidgetShape,
  meta: Omit<ProjectWidgetMeta, "type" | keyof WidgetShape>,
): ProjectWidgetMeta {
  return { type, ...shape, ...meta };
}

export const PROJECT_WIDGET_CATALOG: Record<ProjectWidgetType, ProjectWidgetMeta> = {
  "working-now": widget("working-now", LIST, {
    title: "Working now",
    description: "Chats running or waiting on you.",
    category: "code",
    icon: Pulse,
    dataDomains: ["chats"],
  }),
  lanes: widget("lanes", LIST, {
    title: "Lanes",
    description: "What is happening in each lane: its chat, its pull request, and work not saved yet.",
    category: "code",
    icon: GitBranch,
    dataDomains: ["lanes", "chats", "prs"],
  }),
  issues: widget("issues", LIST, {
    title: "Issues",
    description: "Linear, GitHub, and Jira issues, without duplicates.",
    category: "code",
    icon: ListChecks,
    dataDomains: ["issues", "lanes"],
  }),
  "needs-review": widget("needs-review", LIST, {
    title: "Needs your review",
    description: "Pull requests waiting on you.",
    category: "reviews",
    icon: Eye,
    dataDomains: ["prs"],
  }),
  "pull-requests": widget("pull-requests", LIST, {
    title: "Pull requests",
    description: "Open pull requests and their checks.",
    category: "reviews",
    icon: GitPullRequest,
    dataDomains: ["prs"],
  }),
  "ci-health": widget("ci-health", WIDE, {
    title: "CI health",
    description: "Recent runs on main, the workflows failing now, and your pull requests with failing checks.",
    category: "reviews",
    icon: CheckCircle,
    dataDomains: ["ci", "prs"],
  }),
  scouts: widget("scouts", LIST, {
    title: "Scouts",
    description: "This project's scouts: working, waiting on you, or done.",
    category: "ops",
    icon: Robot,
    dataDomains: ["scouts"],
  }),
  "running-here": widget("running-here", LIST, {
    title: "Running here",
    description: "Dev servers, previews, and simulators.",
    category: "ops",
    icon: TerminalWindow,
    dataDomains: ["running"],
  }),
  "machine-health": widget("machine-health", LIST, {
    title: "Machine health",
    description: "Load, memory and disk of each machine with this project.",
    category: "ops",
    icon: Cpu,
    dataDomains: ["machines"],
  }),
  "latest-proof": widget("latest-proof", WIDE, {
    title: "Latest proof",
    description: "Newest screenshots and recordings from chats.",
    category: "ops",
    icon: Camera,
    dataDomains: ["proof"],
  }),
  feed: widget("feed", LIST, {
    title: "Feed",
    description: "Merges and finished or stuck chats in this project.",
    category: "insights",
    icon: ClockCounterClockwise,
    dataDomains: ["feed", "prs"],
  }),
  "activity-usage": widget("activity-usage", SUMMARY, {
    title: "Activity and usage",
    description: "This project's tokens, chats and spend over two weeks.",
    category: "insights",
    icon: ChartBar,
    dataDomains: ["usage"],
  }),
  "shipped-week": widget("shipped-week", SUMMARY, {
    title: "Shipped this week",
    description: "Pull requests merged since Monday, and the lines they changed.",
    category: "insights",
    icon: RocketLaunch,
    dataDomains: ["prs", "usage"],
  }),
  contributions: widget("contributions", WIDE, {
    title: "Contributions",
    description: "Commits, pull requests and chats per day in this project.",
    category: "insights",
    icon: SquaresFour,
    dataDomains: ["usage"],
  }),
};

export const PROJECT_GALLERY_ORDER: readonly ProjectWidgetType[] = [
  "working-now",
  "lanes",
  "issues",
  "needs-review",
  "pull-requests",
  "ci-health",
  "scouts",
  "running-here",
  "machine-health",
  "latest-proof",
  "feed",
  "activity-usage",
  "shipped-week",
  "contributions",
];

export function projectWidgetShape(type: ProjectWidgetType): WidgetShape {
  return PROJECT_WIDGET_CATALOG[type];
}
