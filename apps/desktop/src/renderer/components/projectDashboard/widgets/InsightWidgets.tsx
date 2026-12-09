import { useMemo } from "react";
import { ChartBar, CheckCircle, ClockCounterClockwise, GitMerge, RocketLaunch, SquaresFour, WarningCircle, XCircle, type Icon } from "@phosphor-icons/react";
import { relativeTimeShort, startOfLocalWeek } from "../../home/widgets/widgetHooks";
import { formatCompact } from "../../../lib/format";
import { localDayKey } from "../../../lib/localDay";
import ContributionSkyline, { type ContributionDay } from "../../ui/ContributionSkyline";
import { openAttentionItem } from "../../projects/ProjectWelcomeSidePanels";
import { showToast } from "../../app/toast/toastStore";
import type { HomeFeedEvent, HomeFeedKind } from "../../home/homeFeed";
import { useProjectDashboardData, type DashboardUsageDay } from "../projectDashboardData";
import { ProjectWidgetCard, useProjectWidgetPreview, type ProjectWidgetProps, WidgetList, LIST_RENDER_CAP } from "./ProjectWidgetCard";

/** The last `count` calendar days up to `todayMs`, oldest first, with empty days filled in. */
function lastDays(days: readonly DashboardUsageDay[], count: number, todayMs: number): DashboardUsageDay[] {
  const byDate = new Map(days.map((day) => [day.date, day]));
  const out: DashboardUsageDay[] = [];
  const today = new Date(todayMs);
  for (let i = count - 1; i >= 0; i--) {
    const date = new Date(today.getFullYear(), today.getMonth(), today.getDate() - i);
    const key = localDayKey(date);
    out.push(byDate.get(key) ?? { date: key, tokens: 0, cost: 0, sessions: 0, commits: 0, prs: 0, insertions: 0, deletions: 0 });
  }
  return out;
}

function shortDate(key: string): string {
  const [y, m, d] = key.split("-").map(Number);
  return new Date(y, (m ?? 1) - 1, d ?? 1).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function UsageLoad({ usage, failed }: { usage: DashboardUsageDay[] | null; failed: boolean }) {
  if (failed && usage == null) return <div className="pd-empty">Could not read this project's activity.</div>;
  return <div className="pd-empty">{usage == null ? "Reading this project's activity…" : "No activity in this project yet."}</div>;
}

// ── Activity and usage: two weeks of tokens as bars, with the totals above ──

export function ActivityUsageWidget({ expanded }: ProjectWidgetProps) {
  const { snapshot, minute } = useProjectDashboardData();
  const usage = snapshot?.usage ?? null;
  // The window moves at midnight with the page's minute clock, not only on a usage update.
  const dayKey = localDayKey(new Date(minute * 60_000));
  const days = useMemo(() => lastDays(usage ?? [], 14, Date.parse(`${dayKey}T12:00:00`)), [usage, dayKey]);
  const totals = days.reduce((sum, day) => ({ tokens: sum.tokens + day.tokens, cost: sum.cost + day.cost, sessions: sum.sessions + day.sessions }), { tokens: 0, cost: 0, sessions: 0 });
  const max = Math.max(1, ...days.map((day) => day.tokens));
  const any = totals.tokens > 0 || totals.sessions > 0;

  return (
    <ProjectWidgetCard icon={ChartBar} title="Activity and usage" scope="14 days" expanded={expanded}>
      {!any ? (
        <UsageLoad usage={usage} failed={snapshot?.usageFailed ?? false} />
      ) : (
        <div className="pdw-usage">
          <div className="pdw-stats">
            <span className="pdw-stat">
              <b className="kit-num">{formatCompact(totals.tokens)}</b>
              <small>tokens</small>
            </span>
            <span className="pdw-stat">
              <b className="kit-num">{totals.sessions}</b>
              <small>chats</small>
            </span>
            {totals.cost > 0 ? (
              <span className="pdw-stat">
                <b className="kit-num">${totals.cost < 100 ? totals.cost.toFixed(2) : Math.round(totals.cost)}</b>
                <small>spend</small>
              </span>
            ) : null}
          </div>
          <div className="pdw-bars" role="img" aria-label={`Tokens per day over 14 days, ${formatCompact(totals.tokens)} in all`}>
            {days.map((day, index) => (
              <span
                key={day.date}
                className="pdw-bar"
                data-today={index === days.length - 1 ? "true" : undefined}
                title={`${shortDate(day.date)}: ${formatCompact(day.tokens)} tokens, ${day.sessions} ${day.sessions === 1 ? "chat" : "chats"}`}
              >
                <span style={{ height: `${Math.max(day.tokens > 0 ? 6 : 2, (day.tokens / max) * 100)}%` }} />
              </span>
            ))}
          </div>
          <div className="pdw-axis">
            <span>{shortDate(days[0].date)}</span>
            <span>Today</span>
          </div>
        </div>
      )}
    </ProjectWidgetCard>
  );
}

// ── Shipped this week: the count, the week's days, and the merges ──

const WEEKDAYS = ["M", "T", "W", "T", "F", "S", "S"];

export function ShippedWeekWidget({ item, expanded }: ProjectWidgetProps) {
  const { snapshot, actions, minute } = useProjectDashboardData();
  // Moves on with the minute clock, so a page left open over Sunday night rolls to the new week.
  const weekStart = useMemo(() => startOfLocalWeek(new Date(minute * 60_000)).getTime(), [minute]);
  const merges = useMemo(
    () => (snapshot?.prs.merged ?? []).filter((pr) => (pr.mergedAt ?? 0) >= weekStart).sort((a, b) => (b.mergedAt ?? 0) - (a.mergedAt ?? 0)),
    [snapshot, weekStart],
  );
  const perDay = useMemo(() => {
    const counts = Array.from({ length: 7 }, () => 0);
    // By the merge's local weekday (Monday first), so a clock change never moves it to the day before.
    for (const pr of merges) counts[(new Date(pr.mergedAt ?? weekStart).getDay() + 6) % 7] += 1;
    return counts;
  }, [merges, weekStart]);
  const lines = merges.reduce((sum, pr) => ({ add: sum.add + (pr.additions ?? 0), del: sum.del + (pr.deletions ?? 0) }), { add: 0, del: 0 });
  const max = Math.max(1, ...perDay);
  const todayIndex = (new Date().getDay() + 6) % 7;
  const shown = merges.slice(0, expanded ? merges.length : LIST_RENDER_CAP);

  return (
    <ProjectWidgetCard icon={RocketLaunch} title="Shipped this week" expanded={expanded}>
      <div className="pdw-shipped">
        <div className="pdw-shipped-top">
          <span className="pdw-shipped-big kit-num">{merges.length}</span>
          <span className="pdw-shipped-words">
            <span>{merges.length === 1 ? "pull request merged" : "pull requests merged"}</span>
            {lines.add + lines.del > 0 ? (
              <span className="pdv-diff-num kit-num">
                <i>+{formatCompact(lines.add)}</i> <b>−{formatCompact(lines.del)}</b>
              </span>
            ) : null}
          </span>
          <span className="pdw-week" aria-label="Merges per day this week">
            {perDay.map((count, index) => (
              <span key={index} className="pdw-week-day" data-today={index === todayIndex ? "true" : undefined} data-future={index > todayIndex ? "true" : undefined} title={`${count} merged`}>
                <span className="pdw-week-bar">
                  <span style={{ height: `${count === 0 ? 0 : Math.max(18, (count / max) * 100)}%` }} />
                </span>
                <span className="pdw-week-letter">{WEEKDAYS[index]}</span>
              </span>
            ))}
          </span>
        </div>
        {shown.length > 0 ? (
          <WidgetList item={item} expanded={expanded} total={merges.length}>
            {shown.map((pr) => (
              <button key={pr.id} type="button" role="listitem" className="pd-row pdw-merge-row" onClick={() => actions.openPr(pr)}>
                <GitMerge size={13} className="pdw-merged-icon" aria-hidden />
                <span className="pd-row-title">{pr.title}</span>
                <span className="pd-row-ago">{relativeTimeShort(pr.mergedAt ?? Date.now())}</span>
              </button>
            ))}
          </WidgetList>
        ) : snapshot?.prs.loaded ? (
          <div className="pd-empty">Nothing merged since Monday.</div>
        ) : null}
      </div>
    </ProjectWidgetCard>
  );
}

// ── Feed: a timeline of what happened here ──

const FEED_LOOK: Partial<Record<HomeFeedKind, { icon: Icon; tone: string; verb: string }>> = {
  pr_merged: { icon: GitMerge, tone: "merge", verb: "Merged" },
  chat_done: { icon: CheckCircle, tone: "ok", verb: "Finished" },
  chat_failed: { icon: XCircle, tone: "crit", verb: "Failed" },
  chat_needs_you: { icon: WarningCircle, tone: "warn", verb: "Needs you" },
};

export function FeedWidget({ item, expanded }: ProjectWidgetProps) {
  const { snapshot, actions } = useProjectDashboardData();
  const inPreview = useProjectWidgetPreview();
  const events = useMemo(() => (snapshot?.feed ?? []).filter((event) => FEED_LOOK[event.kind]), [snapshot]);
  const shown = events.slice(0, expanded ? events.length : LIST_RENDER_CAP);
  const now = Date.now();
  const open = (event: HomeFeedEvent) => {
    if (inPreview) return;
    // The Activity bridge answers with a message when it cannot open the chat.
    if (event.target.kind === "attention") {
      void openAttentionItem(event.target.item).then((error) => {
        if (error) showToast({ tone: "error", title: "Couldn't open that", message: error });
      });
    }
    else if (event.target.kind === "prs") actions.openRoute("/prs");
  };

  return (
    <ProjectWidgetCard icon={ClockCounterClockwise} title="Feed" count={events.length || null} expanded={expanded}>
      {shown.length === 0 ? (
        <div className="pd-empty">Nothing has happened here yet.</div>
      ) : (
        <WidgetList item={item} expanded={expanded} total={events.length}>
          {shown.map((event) => {
            const look = FEED_LOOK[event.kind]!;
            const Glyph = look.icon;
            return (
              <button key={event.id} type="button" role="listitem" className="pd-row pdw-feed-row" data-tone={look.tone} onClick={() => open(event)}>
                <span className="pdw-feed-node">
                  <Glyph size={12} weight="bold" aria-hidden />
                </span>
                <div className="pd-row-main">
                  <div className="pd-row-title">{event.title}</div>
                  <div className="pdw-sub">
                    <span className="pdw-feed-verb">{look.verb}</span>
                    {event.detail ? <span className="pdw-sub-text">{event.detail.split(" · ").filter((part) => part !== snapshot?.projectName).join(" · ")}</span> : null}
                  </div>
                </div>
                <span className="pd-row-ago">{relativeTimeShort(event.at, now)}</span>
              </button>
            );
          })}
        </WidgetList>
      )}
    </ProjectWidgetCard>
  );
}

// ── Contributions: this project's days as the app's contribution skyline ──

export function ContributionsWidget({ expanded }: ProjectWidgetProps) {
  const { snapshot, active } = useProjectDashboardData();
  const inPreview = useProjectWidgetPreview();
  const usage = snapshot?.usage ?? null;
  const data = useMemo<ContributionDay[]>(
    () => (usage ?? []).map((day) => {
      const parts = [
        day.commits > 0 ? `${day.commits} ${day.commits === 1 ? "commit" : "commits"}` : null,
        day.prs > 0 ? `${day.prs} ${day.prs === 1 ? "PR" : "PRs"}` : null,
        day.sessions > 0 ? `${day.sessions} ${day.sessions === 1 ? "chat" : "chats"}` : null,
      ].filter(Boolean);
      return { date: day.date, count: day.commits + day.prs + day.sessions, detail: parts.length ? parts.join(" · ") : undefined };
    }),
    [usage],
  );
  const any = data.some((day) => day.count > 0);

  return (
    <ProjectWidgetCard icon={SquaresFour} title="Contributions" scope="this project" expanded={expanded}>
      {!any ? (
        <UsageLoad usage={usage} failed={snapshot?.usageFailed ?? false} />
      ) : (
        <div className="pdw-contrib">
          <ContributionSkyline data={data} defaultView={inPreview ? "2d" : "3d"} showToggle={!inPreview} unit="contribution" maxWeeks={expanded ? 53 : 30} orbit={!inPreview} paused={!active} />
        </div>
      )}
    </ProjectWidgetCard>
  );
}
