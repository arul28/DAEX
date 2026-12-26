import type { ReactNode } from "react";
import {
  BROWSER_AGENT_ACCESS_MODES,
  BROWSER_AGENT_ACCESS_MODE_COPY,
  BROWSER_AGENT_ACCESS_TITLE,
  browserAgentAccessActions,
  projectNameFromRoot,
  shortAgentId,
  useBrowserAgentAccess,
} from "../chat/browser/browserAgentAccess";
import { ModernRow, ModernRows, ModernSection, SettingsSelect, SettingsToggle } from "./primitives";
import { Banner } from "../ui/notice";
import { useSettingsAction } from "./useSettingsAction";
import "./machineSettings.css";
import { BRAND } from "../../../shared/brand";

/**
 * "Agents can use the ADE browser", mirrored from the browser's own ⋯ menu.
 *
 * Machine-wide (the desktop's global state): the browser's signed-in profile is
 * one per ADE install, so who may drive it is a fact about this machine. The
 * lanes and chats the user allowed are listed under the choice, each with its
 * own Remove. `children`: more rows about what agents may do there.
 */
export function BrowserAgentAccessSection({ children }: { children?: ReactNode }) {
  const snapshot = useBrowserAgentAccess();
  const { busy, error, run } = useSettingsAction();
  // One row's save at a time; a string key keeps the shared hook's shape.
  const act = (work: () => Promise<void>) => run("browser-settings", work);

  const enabled = snapshot?.enabled ?? true;
  const mode = snapshot?.mode ?? "all";
  const grants = snapshot
    ? [
        ...snapshot.laneGrants.map((grant) => ({
          key: `lane:${grant.projectRoot ?? ""}:${grant.laneId}`,
          kind: "Lane",
          name: grant.laneName ?? shortAgentId(grant.laneId),
          detail: projectNameFromRoot(grant.projectRoot),
          revoke: () => browserAgentAccessActions.revoke({
            kind: "lane",
            projectRoot: grant.projectRoot,
            laneId: grant.laneId,
          }),
        })),
        ...snapshot.chatGrants.map((grant) => ({
          key: `chat:${grant.chatSessionId}`,
          kind: "Chat",
          name: grant.chatTitle ?? shortAgentId(grant.chatSessionId),
          detail: grant.laneName ? `lane ${grant.laneName}` : null,
          revoke: () => browserAgentAccessActions.revoke({ kind: "chat", chatSessionId: grant.chatSessionId }),
        })),
      ]
    : [];

  return (
    <ModernSection
      group={`${BRAND.NAME} browser`}
      anchor="browser-agent-access"
      title="Agents"
      hint="An agent that uses it can act as you on any site you are signed in to."
    >
      <ModernRows>
        <ModernRow
          anchor="browser-agent-access-switch"
          title={BROWSER_AGENT_ACCESS_TITLE}
          hint={enabled ? undefined : "Agents are blocked. The browser still works for you."}
          control={(
            <SettingsToggle
              label={BROWSER_AGENT_ACCESS_TITLE}
              checked={enabled}
              disabled={busy != null || !snapshot}
              onChange={(next) => void act(() => browserAgentAccessActions.setEnabled(next))}
            />
          )}
        />
        {enabled ? (
          <ModernRow
            title="Which agents"
            hint={BROWSER_AGENT_ACCESS_MODE_COPY[mode].hint}
            control={(
              <SettingsSelect
                ariaLabel="Which agents can use the browser"
                value={mode}
                options={BROWSER_AGENT_ACCESS_MODES.map((value) => ({ value, label: BROWSER_AGENT_ACCESS_MODE_COPY[value].label }))}
                disabled={busy != null || !snapshot}
                onChange={(next) => void act(() => browserAgentAccessActions.setMode(next))}
              />
            )}
          />
        ) : null}
        {children}
      </ModernRows>

      {grants.length > 0 ? (
        <div className="ade-modern-rows">
          <div className="ade-ms-grant" style={{ paddingTop: 10, paddingBottom: 10 }}>
            <span className="ade-ap-rowtitle" style={{ flex: "none" }}>Allowed</span>
            <span className="ade-modern-muted" style={{ flex: 1, minWidth: 0 }}>
              {mode === "all" ? "Not needed while all agents can use it." : null}
            </span>
            <button
              type="button"
              disabled={busy != null}
              onClick={() => void act(() => browserAgentAccessActions.revoke({ kind: "all" }))}
              className="ade-modern-btn"
              data-variant="ghost"
            >
              Remove all
            </button>
          </div>
          {grants.map((grant) => (
            <div key={grant.key} className="ade-ms-grant">
              <span className="kit-tag" style={{ flex: "none" }}>{grant.kind}</span>
              <span
                className="ade-ms-grant-name"
                title={grant.detail ? `${grant.name} · ${grant.detail}` : grant.name}
              >
                {grant.name}
                {grant.detail ? <span>{` · ${grant.detail}`}</span> : null}
              </span>
              <button
                type="button"
                disabled={busy != null}
                aria-label={`Remove ${grant.kind.toLowerCase()} ${grant.name}`}
                onClick={() => void act(grant.revoke)}
                className="ade-modern-btn"
              >
                Remove
              </button>
            </div>
          ))}
        </div>
      ) : null}

      {error ? (
        <Banner
          layout="inline"
          model={{
            id: "browser-agent-access-error",
            tone: "error",
            title: error,
            report: { surface: "browser_agent_access" },
          }}
        />
      ) : null}
    </ModernSection>
  );
}
