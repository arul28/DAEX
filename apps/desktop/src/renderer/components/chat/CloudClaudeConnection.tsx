import { useRef, useState } from "react";
import { ArrowLeft, CaretRight, CheckCircle, Cloud, Copy, Desktop, LockSimple, Plus } from "@phosphor-icons/react";
import { BRAND } from "../../../shared/brand";
import { cloudClaudeAccountName, isClaudeSetupToken } from "../../../shared/cloudClaude";
import { CLAUDE_SETUP_ID, MAX_PLAN_ACCOUNTS, newPlanAccountId, providerPlanSaved, type PlanAccount } from "../../../shared/providerPlans";
import type { CloudSignInId } from "../../../shared/cloudSignIns";
import { captureError } from "../../../shared/sentry/capture";
import { noteProviderPlans, refreshProviderPlans, useProviderPlan } from "../../lib/providerPlanSwitch";
import { openExternalUrl } from "../../lib/openExternal";
import { isWebClientMode } from "../../lib/webClientMode";
import { accountReadStamp, isAccountReadCurrent, useAccountScope } from "../../state/accountScopedStorage";
import "./cloudClaudeConnection.css";

/** Saves (or, with null, removes) one account's token. True or false is what the account holds now. */
async function change(id: CloudSignInId, token: string | null, name?: string): Promise<boolean | undefined> {
  const web = window.ade.cloudLaunches;
  if (isWebClientMode() && web) {
    const status = token === null ? await web.removeSignIn(id) : await web.saveSignIn(id, token, name);
    if (!status || status.unknown) return undefined;
    noteProviderPlans(status.signIns);
    return providerPlanSaved(status.signIns, id);
  }
  const api = window.ade.cloud;
  const status = token === null ? await api?.cloudSignInRemove?.(id) : await api?.cloudSignInSaveKey?.(id, token, name);
  return status && !status.unknown ? status.saved.find(row => row.id === id)?.saved : undefined;
}

type Props = { onboarding?: boolean; computer?: string; signIn?: () => void; busy?: boolean; onSaved?: () => void };

export function CloudClaudeConnection(props: Props) {
  const owner = useAccountScope();
  const { enabled, saved, accounts } = useProviderPlan("claude");
  // While the switch is off, Settings still lets a person disconnect a saved token.
  if (!enabled && (!(saved || accounts.length) || props.onboarding || props.signIn)) return null;
  return <Connection key={JSON.stringify([owner, props.computer])} {...props} saved={saved} accounts={accounts} locked={!enabled} />;
}

/** The sharing switch does not cover the setup token, so its Off text says what does. */
export function CloudClaudeSharingNote() {
  const { enabled, saved } = useProviderPlan("claude");
  return enabled && saved ? <> Your Claude setup token still works there. Use Disconnect to stop it.</> : null;
}

type Target = { id: CloudSignInId; name?: string; adding?: boolean };
const MAIN: Target = { id: CLAUDE_SETUP_ID };

function Connection({ onboarding, computer, signIn, busy, onSaved, saved, accounts, locked }: Props & {
  saved: boolean; accounts: readonly PlanAccount[]; locked: boolean;
}) {
  const [step, setStep] = useState<"start" | "setup" | "remove" | "saved">("start");
  const [target, setTarget] = useState(MAIN);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [copied, setCopied] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const inFlight = useRef(false);
  const chat = Boolean(signIn);
  const command = "claude setup-token";
  function go(next: typeof step, account = MAIN) {
    setCopied(false);
    setError("");
    setTarget(account);
    setStep(next);
  }
  async function submit(remove = false) {
    if (inFlight.current) return;
    const value = input.current?.value.trim() ?? "";
    const name = target.adding ? cloudClaudeAccountName(nameInput.current?.value) : null;
    if (!remove && target.adding && !name) {
      setError("Give this account a name of up to 40 characters.");
      nameInput.current?.focus();
      return;
    }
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
      const next = await change(target.id, remove ? null : value, name ?? undefined);
      if (!isAccountReadCurrent(stamp)) return;
      if (next !== !remove) throw new Error("The account did not confirm the setup token change.");
      await refreshProviderPlans();
      if (!isAccountReadCurrent(stamp)) return;
      go(chat ? "saved" : "start");
      onSaved?.();
    } catch (cause) {
      // The form's value never goes with the report.
      captureError(cause, { level: "warning", handled: true, fingerprint: ["cloud-claude", remove ? "remove" : "save"] });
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
      <b>Disconnect {target.name ?? "Claude"} from {BRAND.CLOUD_NAME}?</b>
      <small>New chats won’t use this token. Separate computer sign-ins stay connected.</small>
      <div className="ccc-row">{back}<button type="button" className="kit-btn" disabled={saving} onClick={() => void submit(true)}>Disconnect</button></div>
    </> : step === "setup" ? <>
      <div className="ccc-row">{back}<b>{target.adding ? "Add a Claude account" : target.name ? `Replace ${target.name}’s token` : saved ? "Replace setup token" : "Connect all Cloud computers"}</b></div>
      {target.adding && <div className="ccc-step"><span>1</span><div><b>Name this account</b>
        <div className="ccc-field"><input type="text" ref={nameInput} autoFocus maxLength={40} autoComplete="off" spellCheck={false}
          aria-label="Account name" placeholder="Work" disabled={saving} onKeyDown={event => event.stopPropagation()} /></div>
      </div></div>}
      <div className="ccc-step"><span>{target.adding ? 2 : 1}</span><div><b>Run this in Terminal on your computer</b>
        <div className="ccc-field"><code>{command}</code>
          <button type="button" onClick={async () => {
            try { await navigator.clipboard.writeText(command); setCopied(true); }
            catch (cause) {
              console.warn("[cloud-claude] copy failed", cause);
              setError("Select the command and copy it manually.");
            }
          }}><Copy />{copied ? "Copied" : "Copy"}</button></div>
        <small>{target.id === CLAUDE_SETUP_ID ? "Sign in with Claude" : "Sign in with this Claude account"} in your browser. Copy the token that appears in Terminal.</small>
      </div></div>
      <div className="ccc-step"><span>{target.adding ? 3 : 2}</span><div><b>Paste your setup token</b>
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
        <small>{locked ? "Setup tokens are off right now. Sign in on each Cloud computer." : saved || accounts.length ? "Saved for all Cloud computers" : onboarding ? "Connect once, or decide in your first Cloud chat." : "Sign in once for current and future Cloud computers."}</small></div></div>
      {onboarding && saved ? <div className="ccc-row" role="status"><CheckCircle weight="fill" />Setup token saved</div> :
      accounts.length && !onboarding ? <ul className="ccc-accounts">
        {[...(saved ? [{ ...MAIN, name: "Claude" }] : []), ...accounts.map(({ id, name }) => ({ id: id as CloudSignInId, name }))].map(account => (
          <li key={account.id}><span>{account.name}{account.id === CLAUDE_SETUP_ID && <small>Default</small>}</span>
            {!locked && <button type="button" className="ccc-back" onClick={() => go("setup", account)}>Replace token</button>}
            <button type="button" className="ccc-back" onClick={() => go("remove", account)}>Disconnect</button></li>))}
      </ul> :
      <div className="ccc-row">{!locked && <button type="button" className="kit-btn" onClick={() => go("setup")}>{saved ? "Replace token" : onboarding ? "Set up Claude" : "Connect for all Cloud computers"}</button>}
      {saved && <button type="button" className="ccc-back" onClick={() => go("remove")}>Disconnect</button>}</div>}
      {!locked && !onboarding && (accounts.length > 0 || saved) && accounts.length < MAX_PLAN_ACCOUNTS - 1
        && <button type="button" className="ccc-back" onClick={() => go("setup", saved ? { id: newPlanAccountId("claude"), adding: true } : MAIN)}>
          <Plus />{saved ? "Add another account" : "Connect your main account"}</button>}
    </>}
    {error && <small role="alert">{error}</small>}
  </div>;
}
