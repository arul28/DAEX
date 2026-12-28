import React, { useCallback, useEffect, useRef, useState } from "react";
import { ArrowSquareOut, CaretRight, Check, ClipboardText, Copy, SpinnerGap } from "@phosphor-icons/react";
import type { Terminal } from "@xterm/xterm";
import {
  claudeLoginUrl,
  codexDeviceAuthPrompt,
  ensureCloudSignInComputerAwake,
  isCloudComputerAsleepOrBackoffError,
  isCloudPinSleeping,
  isCodexDeviceSettingsHintRelevant,
  isStaleProviderAccountError,
  lastMeaningfulCliErrorLine,
  translateAuthTerminalStartError,
} from "./signInTransport";
import type { AuthTerminalProvider, AuthTerminalRequest, OpenProjectBinding } from "../../../../shared/types";
import { BRAND } from "../../../../shared/brand";
import { openExternalUrl } from "../../../lib/openExternal";
import { useStreamerMode } from "../../../lib/streamerMode";
import { useMachineSlotHold } from "../../../lib/machineSlotHolds";
import { SignInMismatch, SignInSheetDialog, SignInSuccess, signInAccountMismatch } from "./signInSheetParts";
import { useSuccessHold } from "./signInSheetFrame";
import { invalidateAiDiscoveryCache } from "../../../lib/aiDiscoveryCache";
import { useSignInApiKey } from "./keys/SignInApiKey";
import "./signInSheet.css";

const TerminalView = React.lazy(() => import("../../terminals/TerminalView").then(m => ({ default: m.AuthTerminalView })));
const CHATGPT_SECURITY_SETTINGS_URL = "https://chatgpt.com/#settings/Security";

type Props = {
  provider?: AuthTerminalProvider;
  pin: OpenProjectBinding | null;
  machineName: string;
  instanceId?: string | null;
  expectedEmail?: string | null;
  /** False on subscription-only `cli-login:` parent cards where saving an API key cannot release the held CLI. */
  allowApiKey?: boolean;
  /** True for chat/strip/launch recovery so a stale account id falls back once to the machine's default account. */
  fallbackToDefaultAccount?: boolean;
  onClose: (verified: boolean, savedKey?: boolean) => void;
};

export function ProviderTerminalSignInSheet({
  provider = "claude",
  pin,
  machineName,
  instanceId,
  expectedEmail,
  allowApiKey = true,
  fallbackToDefaultAccount = false,
  onClose,
}: Props) {
  const isCodex = provider === "codex";
  const providerLabel = isCodex ? "Codex" : "Claude";
  const streamerMode = useStreamerMode();
  const key = useSignInApiKey(provider, providerLabel, pin, () => {
    invalidateAiDiscoveryCache();
    onClose(false, true);
  });
  const addingKey = allowApiKey && !!key.sheet;
  const [attempt, setAttempt] = useState(0);
  const [waking, setWaking] = useState(false);
  const [ready, setReady] = useState(false);
  const [url, setUrl] = useState<string | null>(null);
  const [deviceCode, setDeviceCode] = useState<string | null>(null);
  const [copiedCode, setCopiedCode] = useState(false);
  const [showTerminal, setShowTerminal] = useState(!isCodex);
  const [failure, setFailure] = useState<{ message: string; kind: "cli-exit" | "host-error" } | null>(null);
  const [notice, setNotice] = useState("");
  const [reconnecting, setReconnecting] = useState(false);
  const [success, setSuccess] = useState<{ email: string | null } | null>(null);
  const term = useRef<Terminal | null>(null);
  const raw = useRef("");
  const target = useRef(pin);
  target.current = pin;
  const close = useRef(onClose);
  close.current = onClose;
  const input = useRef<(request: Partial<AuthTerminalRequest>) => void>(() => {});
  const send = useCallback((data: string) => input.current({ data }), []);
  const resize = useCallback((cols: number, rows: number) => input.current({ cols, rows }), []);
  const bind = useCallback((terminal: Terminal | null) => {
    term.current = terminal;
    if (terminal && raw.current) terminal.write(raw.current);
  }, []);
  const finish = useCallback(() => close.current(true), []);
  const mismatch = !!success && signInAccountMismatch(expectedEmail, success.email);
  useSuccessHold(success && !mismatch ? "done" : "waiting", finish);
  useMachineSlotHold(pin, true);

  useEffect(() => {
    if (addingKey) return;
    let activePin = target.current;
    let activeInstanceId = instanceId ?? null;
    let cancelled = false;
    let id: string | null = null;
    let offset = 0;
    let reading = false;
    let verifying = false;
    let finished = false;
    let exited = false;
    let failedChecks = 0;
    let writes = Promise.resolve();
    raw.current = "";
    setUrl(null);
    setDeviceCode(null);
    setCopiedCode(false);
    setWaking(false);
    setReady(false);
    setNotice("");
    setFailure(null);
    setSuccess(null);
    setReconnecting(false);
    const dispose = () => {
      const ptyId = id;
      id = null;
      if (ptyId) void window.ade.pty.authTerminal({ ptyId, dispose: true }, activePin).catch(() => {});
    };
    const fail = (message: string, kind: "cli-exit" | "host-error" = "host-error") => {
      finished = true;
      setWaking(false);
      setFailure({ message, kind });
      dispose();
    };
    const verify = async () => {
      if (!id || verifying || finished) return;
      verifying = true;
      try {
        const result = await window.ade.pty.authTerminal({ ptyId: id, verify: true }, activePin);
        if (cancelled || finished) return;
        if (result.verified) {
          finished = true;
          dispose();
          setSuccess({ email: result.email ?? null });
          void window.ade.providerInstances.refresh({ provider, instanceId: activeInstanceId ?? undefined }, activePin).catch(() => {});
        } else if (result.exitCode != null && (result.exitCode !== 0 || ++failedChecks >= 3)) {
          // -1 is a terminal that is gone and 0 a login that ended well: neither printed an error.
          const cliLine = result.exitCode > 0 ? lastMeaningfulCliErrorLine(raw.current) : null;
          fail(cliLine ?? `${providerLabel} didn’t finish signing in. Restart to get a new link.`, "cli-exit");
        }
      } catch {
        if (!cancelled) setReconnecting(true);
      } finally { verifying = false; }
    };
    const read = async () => {
      if (!id || reading || finished || exited) return;
      reading = true;
      try {
        const frame = await window.ade.pty.authTerminal({ ptyId: id, offset }, activePin);
        if (cancelled || finished) return;
        setReconnecting(false);
        offset = frame.offset;
        if (frame.output) {
          raw.current = (raw.current + frame.output).slice(-131072);
          term.current?.write(frame.output);
          if (isCodex) {
            const parsed = codexDeviceAuthPrompt(raw.current);
            if (parsed.url) setUrl(parsed.url);
            if (parsed.code) setDeviceCode(parsed.code);
          } else {
            setUrl(claudeLoginUrl(raw.current));
          }
        }
        if (frame.exitCode != null) {
          exited = true;
          void verify();
        }
      } catch {
        if (!cancelled) setReconnecting(true);
      } finally { reading = false; }
    };
    input.current = request => {
      writes = writes.then(async () => {
        if (!id || cancelled || finished) return;
        await window.ade.pty.authTerminal({ ...request, ptyId: id }, activePin);
        void read();
      }).catch(() => { if (!cancelled) setNotice(`Couldn’t send to ${providerLabel}. Try again.`); });
    };
    if (typeof window.ade?.pty?.createAuthTerminal !== "function" || typeof window.ade?.pty?.authTerminal !== "function") {
      fail(`Update DAEX on this computer to open the ${providerLabel} sign-in terminal.`);
      return;
    }
    const startTerminal = async () => {
      let woke = false;
      if (isCloudPinSleeping(activePin)) {
        woke = true;
        setWaking(true);
        activePin = await ensureCloudSignInComputerAwake(activePin, { forceWake: true });
        if (cancelled) return;
        setWaking(false);
      }
      const launch = (useInstanceId: string | null) =>
        window.ade.pty.createAuthTerminal({ provider, authProvider: provider, instanceId: useInstanceId, cols: 92, rows: 24 }, activePin);
      let created;
      try {
        created = await launch(activeInstanceId);
      } catch (error) {
        if (cancelled) return;
        if (!woke && isCloudComputerAsleepOrBackoffError(error)) {
          woke = true;
          setWaking(true);
          activePin = await ensureCloudSignInComputerAwake(activePin, { forceWake: true });
          if (cancelled) return;
          setWaking(false);
          try {
            created = await launch(activeInstanceId);
          } catch (retryError) {
            if (!cancelled && fallbackToDefaultAccount && activeInstanceId && isStaleProviderAccountError(retryError)) {
              activeInstanceId = null;
              created = await launch(null);
            } else {
              throw retryError;
            }
          }
        } else if (fallbackToDefaultAccount && activeInstanceId && isStaleProviderAccountError(error)) {
          activeInstanceId = null;
          created = await launch(null);
        } else {
          throw error;
        }
      }
      id = created.ptyId;
      if (cancelled) return dispose();
      setReady(true);
      void read();
      void verify();
    };
    void startTerminal().catch(error => {
      if (!cancelled) {
        fail(translateAuthTerminalStartError(provider, error, `Couldn’t start ${providerLabel} on this computer.`), "host-error");
      }
    });
    const focus = () => { term.current?.focus(); void read(); void verify(); };
    window.addEventListener("focus", focus);
    const poll = window.setInterval(verify, 2000);
    const stream = window.setInterval(read, 300);
    return () => {
      cancelled = true;
      window.clearInterval(poll);
      window.clearInterval(stream);
      window.removeEventListener("focus", focus);
      input.current = () => {};
      dispose();
    };
  }, [addingKey, attempt, fallbackToDefaultAccount, instanceId, isCodex, pin?.key, provider, providerLabel]);

  const restart = () => setAttempt(n => n + 1);
  const dismiss = () => onClose(!!success && !mismatch);
  const copy = async () => {
    if (!url) return;
    try { await navigator.clipboard.writeText(url); setNotice("Link copied"); }
    catch { setNotice("Clipboard unavailable. Select the link in the terminal."); }
  };
  const copyCode = async () => {
    if (!deviceCode) return;
    try {
      await navigator.clipboard.writeText(deviceCode);
      setCopiedCode(true);
      setNotice("Code copied");
      window.setTimeout(() => setCopiedCode(false), 1800);
    } catch {
      setNotice("Clipboard unavailable. Open the terminal to view the code.");
    }
  };
  const paste = async () => {
    const active = term.current;
    try {
      const text = await navigator.clipboard.readText();
      if (active && active === term.current) { active.paste(text); active.focus(); setNotice(""); }
    } catch { setNotice("Focus the terminal and paste with your keyboard."); }
  };

  if (allowApiKey && key.sheet) return key.sheet;
  const terminalVisible = ready && showTerminal && !(isCodex && streamerMode);
  const showSecuritySettingsHintOnFailure = isCodex && failure != null
    && isCodexDeviceSettingsHintRelevant(failure.kind, failure.message);
  return (
    <SignInSheetDialog
      terminal
      testId={isCodex ? "codex-terminal-sign-in" : "claude-terminal-sign-in"}
      providerId={provider}
      title={`Sign in to ${providerLabel}`}
      place={`on ${machineName}`}
      width={730}
      turn={!!success && !mismatch}
      running={!failure && !success}
      onClose={dismiss}
      closeLabel={`Close ${providerLabel} sign-in`}
      footerStatus={failure || success ? null : waking ? `Waking ${BRAND.CLOUD_NAME}…` : reconnecting ? "Reconnecting…" : !ready ? `Starting ${providerLabel}…` : notice || `Waiting for ${providerLabel}…`}
      actions={success ? [] : [...(allowApiKey ? key.actions : []),
        ...(isCodex && !failure && ready ? [{ label: "Restart", onClick: restart }] : []),
        ...(failure ? [{ label: "Restart sign-in", variant: "solid" as const, onClick: restart }] : [])]}
    >
      {mismatch ? <SignInMismatch expected={expectedEmail!} actual={success!.email!} onTryAgain={restart} onKeep={finish} />
        : success ? <SignInSuccess providerLabel={providerLabel} account={success.email} />
        : failure ? (
          <>
            <p role="alert">{failure.message}</p>
            {showSecuritySettingsHintOnFailure && (
              <p className="ade-sis-hint">
                If device code login is disabled, turn it on in{" "}
                <button
                  type="button"
                  className="inline-flex items-center gap-0.5 underline underline-offset-2 hover:text-fg"
                  onClick={() => openExternalUrl(CHATGPT_SECURITY_SETTINGS_URL)}
                >
                  ChatGPT security settings
                  <ArrowSquareOut size={12} aria-hidden />
                </button>{" "}
                (workspace admins manage this on Business/Enterprise), then restart sign-in.
              </p>
            )}
          </>
        ) : !ready ? (
          <div className="flex items-center gap-2 py-3 text-xs text-muted-fg" role="status">
            <SpinnerGap size={14} className="animate-spin motion-reduce:animate-none" aria-hidden />
            <span>{waking ? `Waking ${BRAND.CLOUD_NAME}…` : `Starting ${providerLabel}…`}</span>
          </div>
        ) : (
          <>
            {expectedEmail && <p className="ade-sis-hint" data-ph-mask="">Use {expectedEmail} when {providerLabel} asks.</p>}
            <div className="ade-sis-claude-actions">
              <button disabled={!url} onClick={() => url && openExternalUrl(url)}><ArrowSquareOut />Start sign-in</button>
              <button aria-label="Copy link" title="Copy link" disabled={!url} onClick={() => void copy()}><Copy /><span>Copy link</span></button>
              {!isCodex && <button disabled={!ready || reconnecting} onClick={() => void paste()}><ClipboardText />Paste to terminal</button>}
            </div>
            {isCodex && (
              <>
                <div className="ade-sis-code-row">
                  <button
                    type="button"
                    className="ade-sis-code"
                    disabled={!deviceCode}
                    onClick={() => void copyCode()}
                    aria-label={deviceCode ? (streamerMode ? "Copy device code (hidden in streamer mode)" : `Copy device code ${deviceCode}`) : "Waiting for device code"}
                    data-ph-mask=""
                  >
                    <span>{!deviceCode ? "Waiting for code…" : streamerMode ? "Code hidden · Click to copy" : deviceCode}</span>
                    {copiedCode ? <Check size={15} aria-hidden /> : <Copy size={15} aria-hidden />}
                  </button>
                </div>
                <p className="ade-sis-hint">
                  Device code login must be turned on in{" "}
                  <button
                    type="button"
                    className="inline-flex items-center gap-0.5 underline underline-offset-2 hover:text-fg"
                    onClick={() => openExternalUrl(CHATGPT_SECURITY_SETTINGS_URL)}
                  >
                    ChatGPT security settings
                    <ArrowSquareOut size={12} aria-hidden />
                  </button>{" "}
                  (workspace admins manage this on Business/Enterprise).
                </p>
                {!streamerMode && (
                  <button
                    type="button"
                    className="ade-sis-output-toggle"
                    aria-expanded={showTerminal}
                    onClick={() => setShowTerminal(open => !open)}
                  >
                    <CaretRight size={12} aria-hidden />
                    {showTerminal ? "Hide terminal" : "Show terminal"}
                  </button>
                )}
              </>
            )}
            {terminalVisible && (
              <React.Suspense fallback={<div className="ade-sis-claude-terminal" />}>
                <TerminalView key={attempt} bind={bind} send={send} resize={resize} />
              </React.Suspense>
            )}
          </>
        )}
    </SignInSheetDialog>
  );
}

export function ClaudeTerminalSignInSheet(props: Props) {
  return <ProviderTerminalSignInSheet {...props} />;
}
