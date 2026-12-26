import { useCallback, useEffect, useState } from "react";
import { ArrowClockwise, CheckCircle, Info, Warning } from "@phosphor-icons/react";
import type { AdeCliStatus } from "../../../shared/types";
import { rendererPlatformAttribute } from "../../lib/platform";
import { ModernRow, ModernRows, SettingsMoreRow } from "./primitives";
import { Banner } from "../ui/notice";
import { plainErrorText } from "../../lib/plainError";
import { BRAND } from "../../../shared/brand";

/**
 * The terminal installer this card's button mirrors: it drops the same `ade`
 * binary and, since it also manages shell PATH, is the answer for machines
 * that never get the desktop app.
 */
const TERMINAL_INSTALL_COMMAND = rendererPlatformAttribute() === "win32"
  ? "irm https://daex.dev/install.ps1 | iex"
  : "curl -fsSL https://daex.dev/install.sh | sh";

type Notice = {
  kind: "success" | "error";
  text: string;
} | null;

/** The `daex` command in the person's own terminal; agents always have it. One closed line of Repair & reset. */
export function AdeCliLine() {
  const [status, setStatus] = useState<AdeCliStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [installing, setInstalling] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);

  const refresh = useCallback(async () => {
    const api = window.ade?.adeCli;
    if (!api) {
      setStatus(null);
      setNotice(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      setStatus(await api.getStatus());
    } catch (error) {
      setNotice({ kind: "error", text: plainErrorText(error, `${BRAND.NAME} couldn't check the command line tool.`) });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const installForUser = async () => {
    const api = window.ade?.adeCli;
    if (!api || !status?.installAvailable) return;
    setInstalling(true);
    setNotice(null);
    try {
      const result = await api.installForUser();
      setStatus(result.status);
      setNotice({ kind: result.ok ? "success" : "error", text: result.message });
    } catch (error) {
      setNotice({ kind: "error", text: plainErrorText(error, `${BRAND.NAME} couldn't install the command line tool.`) });
    } finally {
      setInstalling(false);
    }
  };

  const terminalReady = status?.terminalInstalled === true;
  // `ade` on PATH from before `daex` existed: Install adds the `daex` name.
  const aliasMissing = Boolean(status?.aliasCommand) && status?.terminalAliasCommandPath == null;
  const terminalComplete = terminalReady && !aliasMissing;
  const agentReady = status?.agentPathReady === true;
  const bundledReady = status?.bundledAvailable === true;
  const installTargetDir = status?.installTargetPath
    ? status.installTargetPath.replace(/[\\/](?:daex|ade)(?:-[a-z0-9-]+)?(?:\.(?:exe|cmd))?$/i, "")
    : "";
  let statusTone: "ok" | "warn" | "crit" | undefined;
  let statusLabel = "Not installed";
  if (terminalReady) {
    statusTone = "ok";
    statusLabel = "Installed";
  } else if (bundledReady) {
    statusTone = "warn";
    statusLabel = "Only for agents";
  } else if (status) {
    statusTone = "crit";
    statusLabel = "Unavailable";
  }
  const installDisabled = loading || installing || terminalComplete || !status?.installAvailable || !window.ade?.adeCli;

  return (
    <SettingsMoreRow title="Command line" value={loading ? "Checking…" : statusLabel} entryIds={["general.ade-cli"]} anchor="ade-cli">
      <p className="ade-modern-muted">
        Agents always have the <code className="ade-modern-code">{BRAND.CLI}</code> command. Install it to use it in your own terminal too. <code className="ade-modern-code">{BRAND.LEGACY_CLI}</code> is the same command.
      </p>
      <span className="ade-modern-inline-actions">
        <button
          type="button"
          className="ade-modern-btn"
          data-tone={installDisabled ? undefined : "primary"}
          disabled={installDisabled}
          onClick={() => void installForUser()}
        >
          {installing ? "Installing…" : terminalComplete ? "Installed" : "Install for my terminal"}
        </button>
        <button type="button" className="ade-modern-btn" data-variant="ghost" disabled={loading || installing} onClick={() => void refresh()}>
          <ArrowClockwise size={13} />
          Check again
        </button>
      </span>
      {notice ? (
        <Banner layout="inline" model={{ id: "ade-cli-notice", tone: notice.kind, title: notice.text }} />
      ) : null}

      <ModernRows>
        <ModernRow
          title="Agent sessions"
          hint={agentReady ? `Ready for ${BRAND.NAME} agents` : status?.nextAction ?? "Checking agent PATH"}
          control={<ReadinessTag ready={agentReady} loading={loading} />}
        />
        <ModernRow
          title="Terminal"
          hint={(
            <span className="ade-modern-path">
              {terminalReady ? status?.terminalCommandPath ?? "ade is on PATH" : `Not installed at ${status?.installTargetPath ?? "~/.local/bin/ade"}`}
              {terminalReady && aliasMissing ? ` (${status?.aliasCommand} not installed yet)` : null}
            </span>
          )}
          control={<span className="kit-tag" data-tone={loading ? undefined : statusTone}>{loading ? "Checking" : statusLabel}</span>}
        />
      </ModernRows>

      {!status?.installTargetDirOnPath && status?.installTargetPath ? (
        <div className="ade-modern-note">
          <Info size={14} />
          <span>
            <span className="kit-num" style={{ fontSize: 11 }}>{installTargetDir}</span> is not on your shell's PATH. Add it to use the command in your terminal.
            {" "}On a computer without the app, <code className="ade-modern-code">{TERMINAL_INSTALL_COMMAND}</code> installs it and sets that up for you.
          </span>
        </div>
      ) : null}

      {status?.bundledCommandPath ? (
        <div className="ade-modern-path" style={{ padding: "0 2px" }}>{status.bundledCommandPath}</div>
      ) : null}

      {!status?.installAvailable && !terminalReady ? (
        <p className="ade-modern-muted" style={{ padding: "0 2px" }}>
          {!window.ade?.adeCli
            ? `CLI install status is not available in this build. Agents still use ${BRAND.NAME}'s bundled CLI when launched by ${BRAND.NAME}.`
            : status?.isPackaged
              ? `This ${BRAND.NAME} build did not include the installer.`
              : "Local development uses npm link for Terminal installs."}
        </p>
      ) : null}
    </SettingsMoreRow>
  );
}

function ReadinessTag({ ready, loading }: { ready: boolean; loading: boolean }) {
  if (loading) return <span className="kit-tag">Checking</span>;
  return ready
    ? <span className="kit-tag" data-tone="ok"><CheckCircle size={11} weight="fill" style={{ marginRight: 4 }} />Ready</span>
    : <span className="kit-tag" data-tone="warn"><Warning size={11} weight="fill" style={{ marginRight: 4 }} />Not yet</span>;
}
