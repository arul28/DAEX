import React, { useCallback, useEffect, useRef, useState } from "react";
import { ArrowSquareOut, ClipboardText, Copy } from "@phosphor-icons/react";
import type { Terminal } from "@xterm/xterm";
import { stripAnsiSequences } from "../../../../shared/ansiStrip";
import type { AuthTerminalRequest, OpenProjectBinding } from "../../../../shared/types";
import { openExternalUrl } from "../../../lib/openExternal";
import { plainErrorText } from "../../../lib/plainError";
import { useMachineSlotHold } from "../../../lib/machineSlotHolds";
import { SignInMismatch, SignInSheetDialog, SignInSuccess, signInAccountMismatch } from "./signInSheetParts";
import { useSuccessHold } from "./signInSheetFrame";
import { invalidateAiDiscoveryCache } from "../../../lib/aiDiscoveryCache";
import { useSignInApiKey } from "./keys/SignInApiKey";
import "./signInSheet.css";

const TerminalView = React.lazy(() => import("../../terminals/TerminalView").then(m => ({ default: m.AuthTerminalView })));

// Work on the accumulated stream, never on individual packets. Claude prints
// a blank line or its next prompt after the link. Do not publish a partial URL.
export function claudeLoginUrl(output: string): string | null {
  const text = stripAnsiSequences(output).replace(/\r\n?/g, "\n");
  const lines = text.split("\n");
  for (let i = lines.length - 2; i >= 0; i--) {
    const start = lines[i]!.match(/https:\/\/[^\s<>"']*/i)?.[0];
    if (!start) continue;
    let link = start;
    let next = i + 1;
    while (next < lines.length && /^[\w%&+./=?#~:-]+$/.test(lines[next]!.trim())) {
      link += lines[next++]!.trim();
    }
    if (next >= lines.length || /%(?:[\da-f]?)$/i.test(link)) continue;
    try {
      const url = new URL(link);
      // A single newline may be the first half of a wrapped OAuth link.
      if (next === lines.length - 1 && !lines[next]!.trim()) {
        const query = url.searchParams;
        if (!query.get("client_id") || !(query.get("code_challenge") || query.get("state"))) continue;
      }
      if (!url.username && !url.password && !url.port && /(^|\.)(claude\.ai|anthropic\.com)$/i.test(url.hostname)
        && url.search && /auth|login/i.test(url.pathname)) return link;
    } catch { /* Another output chunk may finish the link. */ }
  }
  return null;
}

type Props = {
  pin: OpenProjectBinding | null;
  machineName: string;
  instanceId?: string | null;
  expectedEmail?: string | null;
  onClose: (verified: boolean, savedKey?: boolean) => void;
};

export function ClaudeTerminalSignInSheet({ pin, machineName, instanceId, expectedEmail, onClose }: Props) {
  const key = useSignInApiKey("claude", "Claude", pin, () => {
    invalidateAiDiscoveryCache();
    onClose(false, true);
  });
  const addingKey = !!key.sheet;
  const [attempt, setAttempt] = useState(0);
  const [ready, setReady] = useState(false);
  const [url, setUrl] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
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
    const at = target.current;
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
    setReady(false);
    setNotice("");
    setFailure(null);
    setSuccess(null);
    setReconnecting(false);
    const dispose = () => {
      const ptyId = id;
      id = null;
      if (ptyId) void window.ade.pty.authTerminal({ ptyId, dispose: true }, at).catch(() => {});
    };
    const fail = (message: string) => {
      finished = true;
      setFailure(message);
      dispose();
    };
    const verify = async () => {
      if (!id || verifying || finished) return;
      verifying = true;
      try {
        const result = await window.ade.pty.authTerminal({ ptyId: id, verify: true }, at);
        if (cancelled || finished) return;
        if (result.verified) {
          finished = true;
          dispose();
          setSuccess({ email: result.email ?? null });
          void window.ade.providerInstances.refresh({ provider: "claude", instanceId: instanceId ?? undefined }, at).catch(() => {});
        } else if (result.exitCode != null && (result.exitCode !== 0 || ++failedChecks >= 3)) {
          fail("Claude didn’t finish signing in. Restart to get a new link.");
        }
      } catch {
        if (!cancelled) setReconnecting(true);
      } finally { verifying = false; }
    };
    const read = async () => {
      if (!id || reading || finished || exited) return;
      reading = true;
      try {
        const frame = await window.ade.pty.authTerminal({ ptyId: id, offset }, at);
        if (cancelled || finished) return;
        setReconnecting(false);
        offset = frame.offset;
        if (frame.output) {
          raw.current = (raw.current + frame.output).slice(-131072);
          term.current?.write(frame.output);
          setUrl(claudeLoginUrl(raw.current));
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
        await window.ade.pty.authTerminal({ ...request, ptyId: id }, at);
        void read();
      }).catch(() => { if (!cancelled) setNotice("Couldn’t send to Claude. Try again."); });
    };
    if (typeof window.ade?.pty?.createAuthTerminal !== "function" || typeof window.ade?.pty?.authTerminal !== "function") {
      fail("Update DAEX on this computer to open the Claude sign-in terminal.");
      return;
    }
    void window.ade.pty.createAuthTerminal({ provider: "claude", instanceId, cols: 92, rows: 24 }, at)
      .then(created => {
        id = created.ptyId;
        if (cancelled) return dispose();
        setReady(true);
        void read();
        void verify();
      }).catch(error => {
        if (!cancelled) fail(plainErrorText(error, "Couldn’t start Claude on this computer."));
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
  }, [addingKey, attempt, instanceId, pin?.key]);

  const restart = () => setAttempt(n => n + 1);
  const dismiss = () => onClose(!!success && !mismatch);
  const copy = async () => {
    if (!url) return;
    try { await navigator.clipboard.writeText(url); setNotice("Link copied"); }
    catch { setNotice("Clipboard unavailable. Select the link in the terminal."); }
  };
  const paste = async () => {
    const active = term.current;
    try {
      const text = await navigator.clipboard.readText();
      if (active && active === term.current) { active.paste(text); active.focus(); setNotice(""); }
    } catch { setNotice("Focus the terminal and paste with your keyboard."); }
  };

  if (key.sheet) return key.sheet;
  return (
    <SignInSheetDialog terminal testId="claude-terminal-sign-in" providerId="claude" title="Sign in to Claude" place={`on ${machineName}`} width={730}
      turn={!!success && !mismatch} running={!failure && !success} onClose={dismiss} closeLabel="Close Claude sign-in"
      footerStatus={failure || success ? null : reconnecting ? "Reconnecting…" : !ready ? "Starting Claude…" : notice || "Waiting for Claude…"}
      actions={success ? [] : [...key.actions,
        ...(failure ? [{ label: "Restart sign-in", variant: "solid" as const, onClick: restart }] : [])]}>
      {mismatch ? <SignInMismatch expected={expectedEmail!} actual={success!.email!} onTryAgain={restart} onKeep={finish} />
        : success ? <SignInSuccess providerLabel="Claude" account={success.email} />
        : failure ? <p role="alert">{failure}</p> : (
          <>
            {expectedEmail && <p className="ade-sis-hint" data-ph-mask="">Use {expectedEmail} when Claude asks.</p>}
            <div className="ade-sis-claude-actions">
              <button disabled={!url} onClick={() => url && openExternalUrl(url)}><ArrowSquareOut />Start sign-in</button>
              <button aria-label="Copy link" title="Copy link" disabled={!url} onClick={() => void copy()}><Copy /><span>Copy link</span></button>
              <button disabled={!ready || reconnecting} onClick={() => void paste()}><ClipboardText />Paste to terminal</button>
            </div>
            <React.Suspense fallback={<div className="ade-sis-claude-terminal" />}>
              {ready ? <TerminalView key={attempt} bind={bind} send={send} resize={resize} /> : <div className="ade-sis-claude-terminal" />}
            </React.Suspense>
          </>
        )}
    </SignInSheetDialog>
  );
}
