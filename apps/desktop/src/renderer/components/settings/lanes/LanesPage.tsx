import React from "react";
import { useNavigate } from "react-router-dom";
import { Archive, ArrowClockwise, CircleNotch } from "@phosphor-icons/react";
import { BRAND } from "../../../../shared/brand";
import type { ProjectLaneHealth } from "../../../../shared/types/projectHealth";
import { relativeWhen } from "../../../lib/format";
import { openLaneOnMachinePath } from "../../../lib/laneNavigation";
import { isWebClientMode } from "../../../lib/webClientMode";
import { Banner } from "../../ui/notice";
import { issuesForPage } from "../health/healthModel";
import { useProjectIgnore } from "../health/ProjectIgnore";
import { ProjectIssueList, useProjectFix } from "../health/ProjectIssues";
import { useHealthData, type HealthData } from "../health/useHealthData";
import { NoProjectCopyNotice } from "../ProjectComputersNotice";
import { LaneAccountNotices, LaneTemplateRow, LaneTemplatesManager, useLaneTemplates } from "../LaneTemplatesSection";
import { NewLaneRows } from "../NewLaneSettingsSection";
import { ModernRows, SettingsLead, SettingsMore, SettingsMoreRow } from "../primitives";
import { PullRequestCheckRow, PullRequestRows, usePullRequestSettings } from "../PrChatTranscriptsSection";
import { ReleaseOnSettleRow, SettleOnMergeRow, useSessionLifecycle } from "../SessionLifecycleSection";
import { useSettingsMachineScope } from "../SettingsMachineScope";
import { settingsRouteFor } from "../settingsManifest";
import { StoragePlatformContext, useStorageBytes } from "../storage/useStorageBytes";
import { LaneBranches } from "./LaneBranches";
import { LaneList } from "./LaneList";
import { laneNotSelectableReason } from "./laneListModel";
import { useBulkLaneArchive, useLaneSizes } from "./useBulkLaneArchive";
import "../machineSettings.css";
import "../health/health.css";
import "./lanes.css";

const NO_ITEMS: never[] = [];

/**
 * Settings › Lanes & pull requests: the project's lanes as branches (gray is
 * safe to archive), how a new lane starts, and what its pull request carries.
 * Everything acts on the machine whose copy the page shows
 * (`useSettingsMachineScope().pin`).
 */
export function LanesPage() {
  // The lane list lives in the project's files, which the hosted web client can't reach.
  return isWebClientMode() ? <LanesPageRows /> : <LanesOverview />;
}

/**
 * The page while no computer with the project is online: the settings that the
 * account holds, read and saved there (a DAEX Cloud pin). The lane list, the
 * templates' contents and what settled chats leave running are on a computer.
 */
export function LanesAccountPage() {
  const templates = useLaneTemplates();
  const pullRequests = usePullRequestSettings();
  return (
    <div className="ade-settings-stack">
      <NoProjectCopyNotice what="The lane list, template editing and settled chats" />
      <ModernRows>
        <NewLaneRows />
        <LaneTemplateRow templates={templates} />
      </ModernRows>
      <section className="ade-ap-section" aria-label="Pull requests">
        <header className="ade-ap-head"><h2>Pull requests</h2></header>
        <ModernRows>
          <PullRequestRows settings={pullRequests} />
          <PullRequestCheckRow settings={pullRequests} />
        </ModernRows>
      </section>
    </div>
  );
}

function LanesPageRows({ lead, lanesLine }: { lead?: React.ReactNode; lanesLine?: React.ReactNode }) {
  const web = isWebClientMode();
  const templates = useLaneTemplates();
  const pullRequests = usePullRequestSettings();
  const lifecycle = useSessionLifecycle();
  const templateCount = templates.templates.length;
  return (
    <div className="ade-settings-stack">
      {lead}
      {web ? null : <LaneAccountNotices templates={templates} />}
      <ModernRows>
        <NewLaneRows />
        {web ? null : <LaneTemplateRow templates={templates} />}
      </ModernRows>
      <section className="ade-ap-section" aria-label="Pull requests">
        <header className="ade-ap-head"><h2>Pull requests</h2></header>
        <ModernRows>
          <PullRequestRows settings={pullRequests} />
          <SettleOnMergeRow lifecycle={lifecycle} />
        </ModernRows>
      </section>
      <SettingsMore>
        {lanesLine}
        {web ? null : (
          <SettingsMoreRow
            title="Lane templates"
            value={templates.loading ? "" : templates.failed ? "Couldn't be read" : templateCount === 0 ? "None" : String(templateCount)}
            entryIds={["lanes-git.lane-templates"]}
            anchor="lane-templates"
          >
            <LaneTemplatesManager templates={templates} />
          </SettingsMoreRow>
        )}
        <PullRequestCheckRow settings={pullRequests} />
        <ReleaseOnSettleRow lifecycle={lifecycle} />
      </SettingsMore>
    </div>
  );
}

function LanesOverview() {
  const { pin, isThisMachine } = useSettingsMachineScope();
  const data = useHealthData(pin, isThisMachine, { storage: true, report: true });
  return (
    // Sizes print in the units of the machine measured.
    <StoragePlatformContext.Provider value={data.storage.snapshot?.platform}>
      <LanesOverviewBody data={data} />
    </StoragePlatformContext.Provider>
  );
}

function LanesOverviewBody({ data }: { data: HealthData }) {
  const { pin, machineId, machineName, isThisMachine } = useSettingsMachineScope();
  const navigate = useNavigate();
  const { bytes } = useStorageBytes();
  const fix = useProjectFix(pin, data.setReport);
  const ignore = useProjectIgnore(pin, data.setReport);
  const { report, loading, checking, error, available } = data.report;
  const reload = React.useCallback(() => {
    void data.loadReport({ force: true });
    void data.loadStorage({ force: true, silent: true });
  }, [data]);
  const sizeOf = useLaneSizes(data.storage.snapshot?.categories.find((category) => category.id === "lanes_worktrees")?.items ?? NO_ITEMS);
  const archive = useBulkLaneArchive(pin, reload);

  // The lanes couldn't be read: the report says so, and an empty list would lie.
  const unread = report?.issues.some((issue) => issue.id === "lanes-failed") ?? false;
  const all: readonly ProjectLaneHealth[] | null = report?.lanes && !unread ? report.lanes : null;
  const main = all?.find((lane) => lane.laneType === "primary");
  const lanes = all?.filter((lane) => lane.laneType !== "primary") ?? null;
  const safe = lanes?.filter((lane) => lane.stale && laneNotSelectableReason(lane) == null) ?? [];
  const safeBytes = safe.reduce((sum, lane) => sum + (sizeOf(lane)?.bytes ?? 0), 0);
  const days = report?.staleAfterDays ?? 14;
  const issues = issuesForPage(report, "lanes").filter((issue) => issue.id !== "stale-lanes");
  const count = lanes?.length ?? 0;

  const lead = (
    <>
      {lanes ? (
        <SettingsLead
          tone="blue"
          art={count > 0 ? (
            <LaneBranches
              lanes={lanes}
              mainName={main?.branch ?? "main"}
              onOpen={(laneId) => navigate(openLaneOnMachinePath(laneId, machineId))}
              onShowAll={() => navigate(settingsRouteFor("lanes-git.lanes"))}
            />
          ) : undefined}
          fact={count === 0
            ? "No lanes yet"
            : `${count === 1 ? "1 lane" : `${count} lanes`}, ${safe.length === 0 ? "none to clear" : `${safe.length} safe to archive`}`}
          sub={count === 0
            ? "Each lane is its own branch and folder, so agents work side by side."
            : safe.length === 0
              ? `A lane is done when its pull request merges or closes, or after ${days} days without use.`
              : `${safe.length === 1 ? "It is" : "They are"} merged, closed or unused for ${days} days, with nothing unsaved.${safeBytes > 0 ? ` Archiving frees about ${bytes(safeBytes)}.` : ""}`}
          action={safe.length > 0 ? (
            <button type="button" className="ade-modern-btn" data-tone="primary" disabled={archive.running} onClick={() => void archive.run(safe, sizeOf)}>
              {archive.running ? <CircleNotch size={13} className="animate-spin" /> : <Archive size={13} />}
              {safe.length === 1 ? "Archive it" : `Archive ${safe.length}`}
            </button>
          ) : undefined}
        />
      ) : loading ? (
        <div className="ade-lead-stage ade-br-stage ade-br-wait" aria-busy="true"><span className="ade-st-shimmer" /></div>
      ) : (
        <Banner
          layout="inline"
          model={{
            id: "lanes-report-error",
            tone: available ? "error" : "info",
            title: available ? `${BRAND.NAME} couldn't read this project's lanes` : `The lane list needs a newer ${BRAND.NAME} on ${isThisMachine ? "this computer" : machineName}`,
            detail: error ?? undefined,
            actions: available ? [{ label: "Try again", onClick: () => void data.loadReport({ force: true }) }] : undefined,
          }}
        />
      )}
      <ProjectIssueList
        issues={issues}
        fixingId={fix.fixingId}
        onFix={(issue) => void fix.runFix(issue)}
        ignore={pin ? ignore.forPage(report, "lanes") : undefined}
      />
    </>
  );
  const lanesLine = all && report && count > 0 ? (
    <SettingsMoreRow
      title="Every lane"
      value={`${count}, checked ${relativeWhen(report.checkedAt)}`}
      entryIds={["lanes-git.lanes"]}
      anchor="lane-list"
    >
      <LaneList lanes={all} staleAfterDays={days} sizeOf={sizeOf} archive={archive} pin={pin} onChanged={reload} />
      <div>
        <button type="button" className="ade-modern-btn" data-size="sm" data-variant="ghost" disabled={checking} onClick={reload}>
          <ArrowClockwise size={12} className={checking ? "animate-spin" : undefined} />
          {checking ? "Checking" : "Check again"}
        </button>
      </div>
    </SettingsMoreRow>
  ) : null;
  return <LanesPageRows lead={lead} lanesLine={lanesLine} />;
}
