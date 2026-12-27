import React from "react";
import { ArrowClockwise, CheckCircle, Robot } from "@phosphor-icons/react";
import { SettingsLead, SettingsMore, SettingsMoreRow, SettingsSubPageHeader } from "../primitives";
import { useCurrentProject } from "../../../lib/useCurrentProject";
import { SkyWindow } from "../art/SettingsSky";
import { ProjectHealthArt, type ProjectHealthArtState } from "../art/ProjectHealthArt";
import { ProjectCopyScopeProvider } from "../ProjectCopyScope";
import { useSettingsMachineScope } from "../SettingsMachineScope";
import type { SettingsMachinePage } from "../SettingsMachinesNav";
import { ProjectLocationSection } from "../ProjectLocationSection";
import { ProjectNameSection } from "../ProjectNameSection";
import { ProjectSection } from "../ProjectSection";
import { ProjectCopiesSection } from "./ProjectCopiesSection";
import { AgentLaunchSetup } from "../../shared/AgentLaunchSetup";
import { Banner } from "../../ui/notice";
import { formatBytes, relativeWhen } from "../../../lib/format";
import { freeSpaceLevel } from "../storage/storageView";
import { FreeSpaceMeter } from "../health/healthCharts";
import { healthAgentPrompt, healthVerdict, issuesForPage } from "../health/healthModel";
import { ProjectIssueList, useProjectFix } from "../health/ProjectIssues";
import { IgnoredList, useProjectIgnore } from "../health/ProjectIgnore";
import { useHealthData } from "../health/useHealthData";
import "../health/health.css";
import "./location.css";
import { isAdeAvailable } from "../../../lib/adeAvailability";
import { BRAND } from "../../../../shared/brand";

/**
 * Settings → This project: live health and drive status at the top, then
 * display name, folder location, copies across computers, and project files /
 * passed checks folded under More.
 *
 * Remote machines: the checks and their fixes go to the machine that owns the
 * project (`pin`). Moving runs in this computer's main process, so
 * `ProjectLocationSection` says so for a project on another computer.
 */
export function LocationPage() {
  const { name: openProject } = useCurrentProject();
  const { pin, isThisMachine, machineName } = useSettingsMachineScope();
  const pinKey = pin?.key ?? null;
  const data = useHealthData(pin, isThisMachine, { report: true });
  const fix = useProjectFix(pin, data.setReport);
  const ignore = useProjectIgnore(pin, data.setReport);
  const [askOpen, setAskOpen] = React.useState(false);
  React.useEffect(() => setAskOpen(false), [pinKey]);
  const { report, loading, checking, error, available } = data.report;
  const issues = issuesForPage(report, "location");
  const verdict = healthVerdict(issues);
  const passed = (report?.checks ?? []).filter((check) => check.ok);
  const drive = report?.drive ?? null;
  const level = drive && drive.totalBytes > 0 ? freeSpaceLevel(drive.freeBytes, drive.totalBytes) : undefined;
  const hasProjectFiles = isAdeAvailable(window.ade.project?.getSnapshot);

  let leadState: ProjectHealthArtState;
  if (!available) leadState = "unavailable";
  else if (!report) leadState = loading ? "loading" : "unavailable";
  else if (verdict.tone === "crit" || level === "crit") leadState = "crit";
  else if (verdict.tone === "warn" || level === "warn") leadState = "warn";
  else leadState = "ok";

  // Another machine calls its own disk "This Mac"; name the machine instead.
  const driveLabel = drive ? (drive.internal && !isThisMachine ? machineName : drive.name) : null;
  const leadFact = loading && !report
    ? "Checking this project…"
    : report
      ? verdict.tone === "ok" && level === "crit"
        ? "This drive is almost full"
        : verdict.tone === "ok" && level === "warn"
          ? "Drive space is low"
          : verdict.title
      : "Project checks";
  const leadSub = report
    ? [
        driveLabel,
        drive && drive.totalBytes > 0 ? `${formatBytes(drive.freeBytes)} free of ${formatBytes(drive.totalBytes)}` : null,
        `Checked ${relativeWhen(report.checkedAt)}`,
      ].filter(Boolean).join(" · ")
    : loading
      ? `Checking files, git links and dependencies on ${isThisMachine ? "this computer" : machineName}.`
      : available
        ? `What is wrong with this project, and a fix for what ${BRAND.NAME} can fix.`
        : `Project checks need a newer ${BRAND.NAME} on ${isThisMachine ? "this computer" : machineName}.`;

  const ignoredEntries = report && pin ? ignore.entriesFor(report, "location") : [];
  const showMore = hasProjectFiles || (report != null && passed.length > 0);

  return (
    <div className="ade-settings-stack">
      <SettingsSubPageHeader title={openProject ?? "This project"} backLabel="Back to Your projects" />
      <div id="project-health" data-settings-anchor="project-health" className="ade-loc-health">
        <SettingsLead
          tone="blue"
          window={(
            <SkyWindow at="38% 52%">
              <ProjectHealthArt
                driveInternal={drive?.internal ?? true}
                hasDrive={drive != null}
                state={leadState}
              />
            </SkyWindow>
          )}
          fact={leadFact}
          sub={leadSub}
          action={available ? (
            <>
              {report && issues.length > 0 && !askOpen ? (
                <button type="button" className="ade-modern-btn" data-tone="primary" onClick={() => setAskOpen(true)}>
                  <Robot size={13} />
                  Ask an agent
                </button>
              ) : null}
              <button
                type="button"
                className="ade-modern-btn"
                data-variant="ghost"
                disabled={checking || loading}
                onClick={() => void data.loadReport({ force: true })}
              >
                <ArrowClockwise size={13} className={checking ? "animate-spin" : undefined} />
                {checking ? "Checking" : "Check again"}
              </button>
            </>
          ) : undefined}
        >
          {drive && drive.totalBytes > 0 ? (
            <div className="ade-loc-lead-meter">
              <FreeSpaceMeter freeBytes={drive.freeBytes} totalBytes={drive.totalBytes} level={level} />
            </div>
          ) : null}
        </SettingsLead>

        {error ? (
          <Banner
            layout="inline"
            model={{
              id: "location-report-error",
              tone: "error",
              title: `${BRAND.NAME} couldn't check this project`,
              detail: error,
              actions: [{ label: "Try again", onClick: () => void data.loadReport({ force: true }) }],
            }}
          />
        ) : null}

        {report && askOpen ? (
          <section className="kit-card">
            <header className="kit-card-head ade-health-card-head">
              <span className="ade-health-card-title">
                <Robot size={14} />
                Ask an agent
              </span>
              <span className="ade-health-card-hint">In the main lane. It explains and asks before changing anything.</span>
            </header>
            <div className="kit-card-body">
              <AgentLaunchSetup
                defaultPrompt={healthAgentPrompt(report, issues)}
                chatTitle="Fix project problems"
                promptLabel="Prompt for the agent"
                pin={pin}
                projectRoot={pin ? null : report.projectRoot}
                onLaunched={() => setAskOpen(false)}
                onCancel={() => setAskOpen(false)}
                failureTitle="Couldn't start the agent"
              />
            </div>
          </section>
        ) : null}

        {report && issues.length > 0 ? (
          <ProjectIssueList
            issues={issues}
            fixingId={fix.fixingId}
            onFix={(issue) => void fix.runFix(issue)}
            ignore={pin ? ignore.forPage(report, "location") : undefined}
          />
        ) : report && ignoredEntries.length > 0 ? (
          <IgnoredList entries={ignoredEntries} busy={ignore.busy} />
        ) : null}
      </div>

      <ProjectNameSection />
      <ProjectLocationSection />
      <ProjectCopiesSection />

      {showMore ? (
        <SettingsMore>
          {hasProjectFiles ? <ProjectSection /> : null}
          {report && passed.length > 0 ? (
            <SettingsMoreRow
              title="Passed checks"
              value={`${passed.length} passed`}
            >
              <ul className="ade-health-passed-list">
                {passed.map((check) => (
                  <li key={check.id}>
                    <CheckCircle size={12} weight="fill" />
                    {check.label}
                  </li>
                ))}
              </ul>
            </SettingsMoreRow>
          ) : null}
        </SettingsMore>
      ) : null}
    </div>
  );
}

/**
 * The rows of this page that need no computer: the project's name, saved to
 * the account through `page` (null when the account can't hold it), and the
 * list of its copies.
 */
export function LocationAccountRows({ page }: { page: SettingsMachinePage | null }) {
  const { name: openProject } = useCurrentProject();
  return (
    <div className="ade-settings-stack">
      <SettingsSubPageHeader title={openProject ?? "This project"} backLabel="Back to Your projects" />
      {page ? <ProjectCopyScopeProvider page={page}><ProjectNameSection /></ProjectCopyScopeProvider> : null}
      <ProjectCopiesSection />
    </div>
  );
}
