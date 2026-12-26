import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CaretDown, WarningCircle } from "@phosphor-icons/react";
import type { AdeCleanupResult, AdeHealthIssue, AdeProjectSnapshot } from "../../../shared/types";
import { SettingsMoreRow } from "./primitives";
import "./machineSettings.css";
import { useSettingsMachineScope } from "./SettingsMachineScope";
import { Banner } from "../ui/notice";
import { requirePin } from "../../state/repositoryScope";
import { plainErrorText } from "../../lib/plainError";
import { BRAND } from "../../../shared/brand";

function basename(filePath: string): string {
  const parts = filePath.split(/[/\\]/);
  return parts[parts.length - 1] || filePath;
}

function formatCleanupNotice(result: AdeCleanupResult, verb: string): string {
  if (!result.changed) return `${verb}: no changes needed.`;
  return `${verb}: ${result.actions.length} change${result.actions.length === 1 ? "" : "s"} applied.`;
}

function countActionableIssues(snapshot: AdeProjectSnapshot): number {
  const missingPaths = snapshot.entries.filter((entry) => !entry.exists).length;
  const healthIssues = snapshot.health.filter((issue) => issue.severity !== "info").length;
  const startupFixes = snapshot.cleanup.changed ? 1 : 0;
  return missingPaths + healthIssues + startupFixes;
}

function CollapsiblePanel({
  title,
  subtitle,
  expanded,
  onToggle,
  children,
}: {
  title: string;
  subtitle: string;
  expanded: boolean;
  onToggle: () => void;
  children: React.ReactNode;
}) {
  return (
    <div className="ade-pj-disclosure">
      <button type="button" onClick={onToggle} aria-expanded={expanded} className="ade-pj-disclosure-btn">
        <CaretDown size={12} weight="bold" className="ade-pj-caret" data-open={expanded || undefined} />
        <span className="ade-pj-disclosure-title">{title}</span>
        <span className="ade-pj-disclosure-sub">{subtitle}</span>
      </button>
      {expanded ? <div className="ade-pj-disclosure-body">{children}</div> : null}
    </div>
  );
}

function IssueCard({ issue }: { issue: AdeHealthIssue }) {
  const tone = issue.severity === "error" ? "crit" : issue.severity === "warning" ? "warn" : undefined;
  return (
    <div className="ade-modern-note" data-tone={tone}>
      <WarningCircle size={14} weight="fill" />
      <div className="ade-modern-note-body">
        <span>{issue.message}</span>
        {issue.relativePath ? <span className="ade-modern-path">{issue.relativePath}</span> : null}
      </div>
    </div>
  );
}

export function ProjectSection() {
  // The copy of the repo the Settings page shows (Settings › This project always
  // hands one).
  const { pin } = useSettingsMachineScope();
  const pinKey = pin?.key ?? null;
  const pinRef = useRef(pin);
  pinRef.current = pin;
  const [snapshot, setSnapshot] = useState<AdeProjectSnapshot | null>(null);
  const [busy, setBusy] = useState<"repair" | "integrity" | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [folderOpen, setFolderOpen] = useState(false);
  const [configOpen, setConfigOpen] = useState(false);

  const refresh = useCallback(async () => {
    const activePin = requirePin(pinRef.current);
    const requestedKey = activePin.key;
    const next = await window.ade.project.getSnapshot(activePin);
    if (pinRef.current?.key === requestedKey) setSnapshot(next);
    return next;
  }, []);

  useEffect(() => {
    const activePin = pinRef.current;
    setSnapshot(null);
    setNotice(null);
    setError(null);
    if (!pinKey || !activePin) return undefined;
    let cancelled = false;
    void refresh().catch((err) => {
      if (!cancelled) setError(plainErrorText(err, `${BRAND.NAME} couldn't read the project settings.`));
    });
    // The change feed of the copy this card shows, on its own machine.
    const unsubscribe = window.ade.project.onStateEvent((event) => {
      setSnapshot(event.snapshot);
      setNotice("Project config reloaded.");
      setError(null);
    }, activePin);
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [pinKey, refresh]);

  const runAction = useCallback(async (
    kind: "repair" | "integrity",
    action: () => Promise<AdeCleanupResult>,
  ) => {
    setBusy(kind);
    setError(null);
    try {
      const result = await action();
      await refresh();
      setNotice(formatCleanupNotice(result, kind === "repair" ? "Folder repair" : "Session log repair"));
    } catch (err) {
      setError(plainErrorText(err, `${BRAND.NAME} couldn't finish the repair.`));
    } finally {
      setBusy(null);
    }
  }, [refresh]);

  const grouped = useMemo(() => {
    const entries = snapshot?.entries ?? [];
    return {
      tracked: entries.filter((entry) => entry.kind === "tracked"),
      ignored: entries.filter((entry) => entry.kind === "ignored"),
      missing: entries.filter((entry) => !entry.exists),
    };
  }, [snapshot]);

  const actionableIssues = snapshot ? countActionableIssues(snapshot) : 0;
  // The folder's real name: `.daex`, or `.ade` in a project that keeps it.
  // Unknown until the snapshot arrives; the loading hint names no folder then.
  const knownFolderName = snapshot ? basename(snapshot.adeDir) : "";
  const folderName = knownFolderName || ".daex";
  const warnings = snapshot ? snapshot.health.filter((issue) => issue.severity !== "info") : [];

  const summaryValue = !snapshot
    ? error ? "Couldn't be read" : "Reading…"
    : actionableIssues > 0
      ? actionableIssues === 1 ? "1 needs attention" : `${actionableIssues} need attention`
      : `In good shape · ${folderName}/`;

  const hint = knownFolderName ? (
    <>
      Chats, lanes and other project data live in a <code className="ade-modern-code">{knownFolderName}/</code> folder inside this repo.
    </>
  ) : (
    <>Chats, lanes and other project data live in {BRAND.NAME}&apos;s data folder inside this repo.</>
  );

  const layoutSubtitle = grouped.missing.length > 0
    ? `${grouped.missing.length} missing · ${grouped.tracked.length} in git · ${grouped.ignored.length} local only`
    : `${grouped.tracked.length} in git · ${grouped.ignored.length} local only`;

  return (
    <SettingsMoreRow
      title="Project files"
      value={summaryValue}
      anchor="project"
      entryIds={["storage.project-files"]}
      startOpen={actionableIssues > 0}
    >
      {!snapshot ? (
        <div className="ade-modern-stack">
          <p className="ade-modern-muted">{error ? hint : "Reading project files…"}</p>
          {error ? (
            <Banner layout="inline" model={{ id: "project-section-error", tone: "error", title: error }} />
          ) : null}
        </div>
      ) : (
        <div className="ade-modern-stack">
          <div className="ade-pj-top">
            <p className="ade-modern-muted">{hint}</p>
            <div className="ade-pj-actions">
              <button
                type="button"
                className="ade-modern-btn"
                data-variant="ghost"
                data-size="sm"
                disabled={busy != null}
                onClick={() => void runAction("integrity", async () => window.ade.project.runIntegrityCheck(requirePin(pinRef.current)))}
              >
                {busy === "integrity" ? "Repairing…" : "Repair session logs"}
              </button>
              <button
                type="button"
                className="ade-modern-btn"
                data-size="sm"
                data-tone={actionableIssues > 0 ? "primary" : undefined}
                disabled={busy != null}
                onClick={() => void runAction("repair", async () => window.ade.project.initializeOrRepair(requirePin(pinRef.current)))}
              >
                {busy === "repair" ? "Repairing…" : `Fix ${folderName} folder`}
              </button>
            </div>
          </div>

          {warnings.length > 0 ? (
            <div className="ade-modern-stack" style={{ gap: 8 }}>
              {warnings.map((issue, index) => (
                <IssueCard key={`${issue.code}:${index}`} issue={issue} />
              ))}
            </div>
          ) : null}

          {notice ? (
            <Banner layout="inline" model={{ id: "project-section-notice", tone: "success", title: notice }} />
          ) : null}
          {error ? (
            <Banner layout="inline" model={{ id: "project-section-error", tone: "error", title: error }} />
          ) : null}

          <div className="ade-modern-rows">
            <CollapsiblePanel
              title="Folder layout"
              subtitle={layoutSubtitle}
              expanded={folderOpen}
              onToggle={() => setFolderOpen((open) => !open)}
            >
              <div className="ade-pj-entries">
                {snapshot.entries.map((entry) => (
                  <div key={entry.relativePath} className="ade-pj-entry">
                    <span className="ade-modern-path" style={{ color: "var(--color-fg)" }}>{folderName}/{entry.relativePath}</span>
                    <span style={{ display: "flex", gap: 6, flex: "none" }}>
                      <span className="kit-tag">{entry.kind === "tracked" ? "In git" : "Local only"}</span>
                      <span className="kit-tag" data-tone={entry.exists ? "ok" : "warn"}>{entry.exists ? "Present" : "Missing"}</span>
                    </span>
                  </div>
                ))}
              </div>
              {snapshot.cleanup.actions.length > 0 ? (
                <div className="ade-modern-path" style={{ marginTop: 10, display: "grid", gap: 4 }}>
                  {snapshot.cleanup.actions.slice(0, 8).map((action, index) => (
                    <div key={`${action.relativePath}:${index}`}>
                      {action.kind} {action.relativePath}{action.detail ? ` - ${action.detail}` : ""}
                    </div>
                  ))}
                </div>
              ) : null}
            </CollapsiblePanel>

            <CollapsiblePanel
              title="Config files"
              subtitle="This project's settings on this computer"
              expanded={configOpen}
              onToggle={() => setConfigOpen((open) => !open)}
            >
              <dl className="ade-modern-facts">
                <dt>Settings</dt>
                <dd className="ade-modern-path">{snapshot.config.localPath}</dd>
                <dt>Secrets</dt>
                <dd className="ade-modern-path">{snapshot.config.secretPath}</dd>
              </dl>
            </CollapsiblePanel>
          </div>
        </div>
      )}
    </SettingsMoreRow>
  );
}
