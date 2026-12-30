import { useCallback, useEffect, useState } from "react";
import { SpinnerGap, Terminal, X } from "@phosphor-icons/react";
import type { AuthTerminalProvider, OpenProjectBinding } from "../../../shared/types";
import { isClaudePassAccountId } from "../../../shared/types/providerLogins";
import { ProviderTerminalSignInSheet } from "../settings/providers/ClaudeTerminalSignInSheet";
import { cn } from "../ui/cn";

type WorkNavigate = (path: string) => void;

export function revealTerminalSessionInWork(
  navigate: WorkNavigate,
  terminal: { terminalId: string; laneId: string },
  delayMs = 80,
): void {
  navigate("/work");
  window.setTimeout(() => {
    window.dispatchEvent(new CustomEvent("ade:work:select-session", {
      detail: { sessionId: terminal.terminalId, laneId: terminal.laneId },
    }));
  }, delayMs);
}

function dismissedKey(storageKey: string): string {
  return `ade.claudeLoginPrompt.dismissed.v1:${storageKey}`;
}

function readDismissed(storageKey: string): boolean {
  try {
    return window.sessionStorage.getItem(dismissedKey(storageKey)) === "1";
  } catch {
    return false;
  }
}

function writeDismissed(storageKey: string): void {
  try {
    window.sessionStorage.setItem(dismissedKey(storageKey), "1");
  } catch {
    // Best-effort per-window dismissal.
  }
}

function clearDismissed(storageKey: string): void {
  try {
    window.sessionStorage.removeItem(dismissedKey(storageKey));
  } catch {
    // Best-effort per-window dismissal reset.
  }
}

export function ClaudeLoginPromptButton({
  provider = "claude",
  visible,
  storageKey,
  instanceId,
  runtimePin = null,
  dismissible = true,
  className,
}: {
  provider?: AuthTerminalProvider;
  visible: boolean;
  storageKey: string;
  instanceId?: string | null;
  runtimePin?: OpenProjectBinding | null;
  dismissible?: boolean;
  className?: string;
}) {
  const providerLabel = provider === "codex" ? "Codex" : "Claude";
  const [dismissed, setDismissed] = useState(() => readDismissed(storageKey));
  const [opening, setOpening] = useState(false);

  useEffect(() => {
    setDismissed(readDismissed(storageKey));
  }, [storageKey]);

  useEffect(() => {
    if (visible) return;
    clearDismissed(storageKey);
    setDismissed(false);
  }, [storageKey, visible]);

  const dismiss = useCallback(() => {
    writeDismissed(storageKey);
    setDismissed(true);
  }, [storageKey]);

  if (!visible || (dismissible && dismissed)) return null;

  return (
    <div className={cn("relative inline-flex shrink-0 items-center", className)}>
      <div className="inline-flex h-6 overflow-hidden rounded-md border border-[#d97757]/35 bg-[#d97757]/15 shadow-[0_0_18px_rgba(217,119,87,0.12)]">
        <button
          type="button"
          onClick={() => setOpening(true)}
          disabled={opening}
          className="inline-flex h-full items-center gap-1.5 px-2 font-sans text-[10px] font-semibold text-tone-[#ffd7c2] transition-colors hover:bg-[#d97757]/18 disabled:cursor-not-allowed disabled:opacity-55"
          title={`Open a private ${providerLabel} sign-in terminal`}
          aria-label={`Login to ${providerLabel}`}
        >
          {opening ? <SpinnerGap size={12} className="animate-spin" aria-hidden /> : <Terminal size={12} weight="bold" aria-hidden />}
          <span className="whitespace-nowrap">Login to {providerLabel}</span>
        </button>
        {dismissible ? (
          <button
            type="button"
            onClick={dismiss}
            className="inline-flex h-full w-5 items-center justify-center border-l border-[#d97757]/25 text-tone-[#ffd7c2]/65 transition-colors hover:bg-[#d97757]/18 hover:text-tone-[#ffe4d5]"
            aria-label={`Dismiss ${providerLabel} login prompt`}
            title="Dismiss"
          >
            <X size={10} weight="bold" aria-hidden />
          </button>
        ) : null}
      </div>
      {opening && <ProviderTerminalSignInSheet
        provider={provider}
        pin={runtimePin}
        instanceId={isClaudePassAccountId(instanceId) ? null : instanceId}
        machineName={runtimePin?.kind === "remote" ? runtimePin.runtimeName || runtimePin.displayName || "this computer" : "this computer"}
        onClose={(ok, savedKey) => {
          setOpening(false);
          if (ok || savedKey) dismiss();
        }}
      />}
    </div>
  );
}
