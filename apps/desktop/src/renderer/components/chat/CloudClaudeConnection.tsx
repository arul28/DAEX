import { useEffect, useRef, useState } from "react";
import { ArrowLeft, CaretRight, CheckCircle, Cloud, Copy, Desktop, LockSimple } from "@phosphor-icons/react";
import { BRAND } from "../../../shared/brand";
import { CLAUDE_SETUP_ID, cloudClaudeSetup, isClaudeSetupToken } from "../../../shared/cloudClaude";
import { openExternalUrl } from "../../lib/openExternal";
import { isWebClientMode } from "../../lib/webClientMode";
import { accountReadStamp, isAccountReadCurrent, useAccountScope } from "../../state/accountScopedStorage";
import "./cloudClaudeConnection.css";

async function connection(token?: string | null) {
  const web = window.ade.cloudLaunches;
  if (isWebClientMode() && web) {
    const status = token === undefined ? await web.signIns()
      : token === null ? await web.removeSignIn(CLAUDE_SETUP_ID) : await web.saveSignIn(CLAUDE_SETUP_ID, token);
    return status && !status.unknown ? status.signIns.find(row => row.id === CLAUDE_SETUP_ID)?.saved : undefined;
  }
  const api = window.ade.cloud;
  if (token === undefined) return (await api?.providerKeys?.())?.find(row => row.id === CLAUDE_SETUP_ID)?.saved;
  const status = token === null ? await api?.cloudSignInRemove?.(CLAUDE_SETUP_ID) : await api?.cloudSignInSaveKey?.(CLAUDE_SETUP_ID, token);
  return status && !status.unknown ? status.saved.find(row => row.id === CLAUDE_SETUP_ID)?.saved : undefined;
}

type Props = { onboarding?: boolean; computer?: string; signIn?: () => void; busy?: boolean; onSaved?: () => void };

export function CloudClaudeConnection(props: Props) {
  const owner = useAccountScope();
  return cloudClaudeSetup ? <Connection key={JSON.stringify([owner, props.computer])} {...props} /> : null;
}

function Connection({ onboarding, computer, signIn, busy, onSaved }: Props) {
  const [step, setStep] = useState<"start" | "setup" | "remove" | "saved">("start");
  const [saved, setSaved] = useState<boolean>();
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [copied, setCopied] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const inFlight = useRef(false);
  const generation = useRef(0);
  const chat = Boolean(signIn);
  const command = "claude setup-token";
  useEffect(() => {
    const stamp = accountReadStamp();
    const load = () => {
      const read = ++generation.current;
      void connection().catch(() => undefined).then(value => {
        if (read === generation.current && isAccountReadCurrent(stamp)) setSaved(value);
      });
    };
    load();
    const off = window.ade.cloud?.onCloudSignInChanged?.(load);
    return () => { generation.current++; off?.(); };
  }, []);
  function go(next: typeof step) {
    setCopied(false);
    setError("");
    setStep(next);
  }
  async function submit(remove = false) {
    if (inFlight.current) return;
    const value = input.current?.value.trim() ?? "";
    if (!remove && !isClaudeSetupToken(value)) {
      setError("Paste the whole setup token from Terminal. API keys go in Providers.");
      return;
    }
    if (input.current) input.current.value = "";
    const stamp = accountReadStamp();
    inFlight.current = true;
    setSaving(true);
    setError("");
    try {
      generation.current++;
      const next = await connection(remove ? null : value);
      if (!isAccountReadCurrent(stamp)) return;
      if (next !== !remove) throw new Error();
      generation.current++;
      setSaved(next);
      go(chat ? "saved" : "start");
      onSaved?.();
    } catch {
      setError("Couldn’t confirm the change. Check your connection and try again.");
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  }
  const back = <button type="button" className="ccc-back" disabled={saving} onClick={() => go("start")}><ArrowLeft /> Back</button>;
  return <div className="ccc">
    {step === "saved" ? <div className="ccc-row" role="status"><CheckCircle weight="fill" /><div><b>Setup token saved</b><small>Waiting for Claude Code to connect…</small></div></div>
    : step === "remove" ? <>
      <b>Disconnect Claude from {BRAND.CLOUD_NAME}?</b>
      <small>New chats won’t use this token. Separate computer sign-ins stay connected.</small>
      <div className="ccc-row">{back}<button type="button" className="kit-btn" disabled={saving} onClick={() => void submit(true)}>Disconnect</button></div>
    </> : step === "setup" ? <>
      <div className="ccc-row">{back}<b>{saved ? "Replace setup token" : "Connect all Cloud computers"}</b></div>
      <div className="ccc-step"><span>1</span><div><b>Run this in Terminal on your computer</b>
        <div className="ccc-field"><code>{command}</code>
          <button type="button" onClick={async () => {
            try { await navigator.clipboard.writeText(command); setCopied(true); }
            catch { setError("Select the command and copy it manually."); }
          }}><Copy />{copied ? "Copied" : "Copy"}</button></div>
        <small>Sign in with Claude in your browser. Copy the token that appears in Terminal.</small>
      </div></div>
      <div className="ccc-step"><span>2</span><div><b>Paste your setup token</b>
        <div className="ccc-field"><LockSimple /><input type="password" ref={input} data-ph-mask="" autoComplete="off" spellCheck={false}
          aria-label="Claude setup token" placeholder="Setup token" disabled={saving}
          onKeyDown={event => { event.stopPropagation(); if (event.key === "Enter") { event.preventDefault(); void submit(); } }} /></div>
        <small>Encrypted for {BRAND.CLOUD_NAME} only. Never added to your messages.</small>
      </div></div>
      <button type="button" className="kit-btn kit-btn-primary" disabled={saving} onClick={() => void submit()}>
        {saving ? "Saving…" : chat ? "Connect and continue" : "Save for Cloud"}
      </button>
    </> : chat ? <>
      <b>Where should Claude stay signed in?</b>
      <button type="button" className="ccc-choice" disabled={busy} onClick={signIn}>
        <Desktop /><span><b>{busy ? "Connecting…" : "Only this computer"}</b><small>Sign in with Claude on {computer}. Other computers will ask separately.</small></span><CaretRight />
      </button>
      <button type="button" className="ccc-choice" disabled={busy} onClick={() => go("setup")}>
        <Cloud /><span><b>{saved ? "Replace Cloud setup token" : "All my " + BRAND.CLOUD_NAME + " computers"}</b>
        <small>{saved ? "If your token expired, connect again." : "Set up once. Skip sign-in on future Cloud computers."}</small></span><CaretRight />
      </button>
      <small>Personal computers keep their own sign-ins.</small>
      <button type="button" className="ccc-back" onClick={() => void openExternalUrl("https://claude.ai/login")}>New to Claude? Create an account ↗</button>
    </> : <>
      <div className="ccc-row"><Cloud /><div><b>Claude subscription</b>
        <small>{saved ? "Saved for all Cloud computers" : onboarding ? "Connect once, or decide in your first Cloud chat." : "Sign in once for current and future Cloud computers."}</small></div></div>
      {onboarding && saved ? <div className="ccc-row" role="status"><CheckCircle weight="fill" />Setup token saved</div> :
      <div className="ccc-row"><button type="button" className="kit-btn" onClick={() => go("setup")}>{saved ? "Replace token" : onboarding ? "Set up Claude" : "Connect for all Cloud computers"}</button>
      {saved && <button type="button" className="ccc-back" onClick={() => go("remove")}>Disconnect</button>}</div>}
    </>}
    {error && <small role="alert">{error}</small>}
  </div>;
}
