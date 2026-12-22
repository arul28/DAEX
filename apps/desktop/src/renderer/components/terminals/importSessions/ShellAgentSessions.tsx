import { useCallback, useEffect, useRef, useState } from "react";
import { CircleNotch } from "@phosphor-icons/react";
import type { OpenProjectBinding, TerminalSessionSummary } from "../../../../shared/types";
import { importProviderLabel, planImport, type ImportPlanAction } from "../../../../shared/externalSessionPolicy";
import { BRAND } from "../../../../shared/brand";
import { Banner } from "../../ui/notice";
import { ToolLogo } from "../ToolLogos";
import {
  getExternalSessionsApi,
  normalizeListResult,
  PROVIDER_TOOL_TYPE,
  type ExternalSessionImportResult,
  type ExternalSessionSource,
  type ExternalSessionSummary,
} from "./contract";
import { defaultForkModel, readImportedSessionRef, sessionKey, type ImportedSessionRef } from "./importBrowserModel";
import { MetaSeparator } from "./ImportSessionParts";
import { formatPromptCount, formatUpdatedAt, sessionHeading } from "./sessionPresentation";
import "./importSessions.css";

/** How long "Continue anyway" stays armed after the first click on a live session. */
const LIVE_CONFIRM_MS = 4000;

export type ShellAgentSessionsProps = {
  /** An ended plain shell. */
  shell: Pick<TerminalSessionSummary, "id" | "laneId" | "endedAt">;
  /** The shell's own computer; the sessions are on its disk. */
  runtimePin: OpenProjectBinding | null;
  onImported: (summary: ExternalSessionSummary, result: ExternalSessionImportResult, source?: ExternalSessionSource) => void;
  onOpenExisting?: (ref: ImportedSessionRef, source?: ExternalSessionSource) => void;
};

/** The import handlers read only the computer from their source. */
function sourceForPin(pin: OpenProjectBinding | null): ExternalSessionSource | undefined {
  return pin
    ? { machineId: pin.key, machineName: "", lanes: [], binding: pin, runtimePin: pin, online: true }
    : undefined;
}

/**
 * The agent sessions the person ran by hand in an ended shell, each one press
 * away from a chat. Renders nothing for a shell that ran none.
 */
export function ShellAgentSessions({ shell, runtimePin, onImported, onOpenExisting }: ShellAgentSessionsProps) {
  const [rows, setRows] = useState<ExternalSessionSummary[]>([]);
  const [running, setRunning] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const confirmTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const { id: shellId, laneId, endedAt } = shell;
  // A lane refresh rebuilds the pin with the same key; only another computer is another list.
  const pinKey = runtimePin?.key ?? null;
  const pinRef = useRef(runtimePin);
  pinRef.current = runtimePin;

  useEffect(() => {
    let alive = true;
    setRows([]);
    setError(null);
    setConfirming(null);
    const api = getExternalSessionsApi();
    if (!api) return;
    const request = { ranInTerminal: true, sessionId: shellId, scope: "project" as const, laneId };
    const pin = pinKey ? pinRef.current : null;
    void (pin ? api.list(request, pin) : api.list(request)).then(
      (result) => {
        if (alive) setRows(normalizeListResult(result).filter((row) => row.ranInTerminal));
      },
      // An offer, not an answer the person asked for: without it the shell's
      // output still shows, and Import still lists every session.
      () => undefined,
    );
    return () => {
      alive = false;
    };
  }, [endedAt, laneId, pinKey, shellId]);

  useEffect(() => () => {
    if (confirmTimer.current) clearTimeout(confirmTimer.current);
  }, []);

  const run = useCallback(async (summary: ExternalSessionSummary, action: ImportPlanAction, targetLaneId: string) => {
    const api = getExternalSessionsApi();
    if (!api) return;
    const key = `${sessionKey(summary)}:${action.target}`;
    if (action.confirmBeforeRun && confirming !== key) {
      setConfirming(key);
      if (confirmTimer.current) clearTimeout(confirmTimer.current);
      confirmTimer.current = setTimeout(() => setConfirming(null), LIVE_CONFIRM_MS);
      return;
    }
    setConfirming(null);
    setRunning(key);
    setError(null);
    try {
      const request = {
        provider: summary.provider,
        sessionId: summary.id,
        laneId: targetLaneId,
        target: action.target,
        mode: action.mode,
        ...(action.needsModel ? { model: defaultForkModel(summary) } : {}),
      };
      const pin = pinRef.current;
      const result = pin ? await api.import(request, pin) : await api.import(request);
      onImported(summary, result, sourceForPin(pin));
    } catch {
      setError(`Couldn't open "${sessionHeading(summary)}" ${action.target === "chat" ? "as a chat" : "in the CLI"}. Try again, or use Import on the new chat page.`);
    } finally {
      setRunning(null);
    }
  }, [confirming, onImported]);

  if (!rows.length) return null;
  return (
    <section className="shell-agents" aria-label="Agent sessions from this shell">
      {rows.map((summary) => {
        const key = sessionKey(summary);
        const opened = summary.alreadyImported ? readImportedSessionRef(summary) : null;
        const homeLane = summary.home?.kind === "lane" ? summary.home.laneId ?? null : null;
        const planFor = (surface: "chat" | "cli") => planImport(summary, { surface, targetLaneId: homeLane ?? laneId, originLaneId: laneId });
        const chat = planFor("chat");
        const cli = planFor("cli");
        const chatAction = chat.surface === "chat" ? chat.primary : null;
        const cliAction = cli.surface === "cli" && cli.primary?.mode === "resume" ? cli.primary : null;
        const meta = [
          importProviderLabel(summary.provider),
          formatUpdatedAt(summary.updatedAt),
          formatPromptCount(summary.messageCount),
          summary.ranInTerminal === "time" ? "Started while this shell was open" : "",
        ].filter(Boolean);
        const button = (action: ImportPlanAction | null, lane: string | null, label: string, className: string) => {
          if (!action || !lane) return null;
          const actionKey = `${key}:${action.target}`;
          return (
            <button
              type="button"
              className={className}
              data-size="sm"
              data-tone={confirming === actionKey ? "warn" : undefined}
              disabled={running !== null}
              onClick={() => void run(summary, action, lane)}
            >
              {running === actionKey ? <CircleNotch size={12} className="animate-spin" /> : null}
              {confirming === actionKey ? "Continue anyway" : label}
            </button>
          );
        };
        return (
          <div key={key} className="shell-agent">
            <ToolLogo toolType={PROVIDER_TOOL_TYPE[summary.provider]} size={16} className="shrink-0" />
            <div className="min-w-0 flex-1">
              <div className="shell-agent-title" title={sessionHeading(summary)}>{sessionHeading(summary)}</div>
              <div className="import-meta">
                {meta.map((text, index) => (
                  <span key={text} className="inline-flex min-w-0 items-center gap-1.5">
                    {index ? <MetaSeparator /> : null}
                    <span className="truncate">{text}</span>
                  </span>
                ))}
              </div>
            </div>
            {opened && onOpenExisting ? (
              <button
                type="button"
                className="kit-btn kit-btn-primary"
                data-size="sm"
                onClick={() => onOpenExisting(opened, sourceForPin(runtimePin))}
              >
                Open in {BRAND.NAME}
              </button>
            ) : (
              <>
                {button(cliAction, cli.targetLaneId, "Continue in CLI", "kit-btn kit-btn-ghost")}
                {button(
                  chatAction,
                  chat.targetLaneId,
                  chatAction?.mode === "resume" ? "Continue as chat" : "Open as chat",
                  "kit-btn kit-btn-primary",
                )}
              </>
            )}
          </div>
        );
      })}
      {confirming ? <p className="shell-agents-note">This session may still be open somewhere else. Close it there first.</p> : null}
      {error ? <Banner layout="inline" model={{ id: "shell-agent-error", tone: "error", title: error }} /> : null}
    </section>
  );
}
