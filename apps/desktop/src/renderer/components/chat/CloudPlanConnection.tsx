import { useEffect, useRef, useState } from "react";
import { ArrowLeft, CaretRight, CheckCircle, Cloud, Copy, Desktop, LockSimple, Plus } from "@phosphor-icons/react";
import { BRAND } from "../../../shared/brand";
import { cloudClaudeAccountName, isClaudeSetupToken } from "../../../shared/cloudClaude";
import type { CloudSignInId } from "../../../shared/cloudSignIns";
import {
  MAX_PLAN_ACCOUNTS, newPlanAccountId, PLAN_PROVIDERS, providerPlanMainId, providerPlanSaved, savedPlanRuns, type CodexPlanSignIn, type PlanProvider,
} from "../../../shared/providerPlans";
import { captureError } from "../../../shared/sentry/capture";
import { runAccountCall } from "../../lib/adeCloudAccountRead";
import { openExternalUrl } from "../../lib/openExternal";
import {
  noteProviderPlans, planAccountIdFor, refreshProviderPlans, useProviderPlan, useProviderPlans, type ProviderPlanState,
} from "../../lib/providerPlanSwitch";
import { isWebClientMode } from "../../lib/webClientMode";
import { accountReadStamp, isAccountReadCurrent, useAccountScope } from "../../state/accountScopedStorage";
import { SignInCodePanel, useEnterOpensSignInPage } from "../settings/providers/signInSheetParts";
import { Banner } from "../ui/notice/Banner";
import { ProviderLogo } from "../shared/ProviderLogos";
import "./cloudPlanConnection.css";

/** Saves a Claude token or, with null, disconnects any plan account. True or false is what the account holds now. */
async function change(id: CloudSignInId, token: string | null, name?: string): Promise<boolean | undefined> {
  const web = window.ade.cloudLaunches;
  if (isWebClientMode() && web) {
    const stamp = accountReadStamp();
    const status = token === null ? await web.removeSignIn(id) : await web.saveSignIn(id, token, name);
    // An answer that lands after an account switch is the earlier account's.
    if (!status || status.unknown || !isAccountReadCurrent(stamp)) return undefined;
    noteProviderPlans(status.signIns);
    return providerPlanSaved(status.signIns, id);
  }
  const api = window.ade.cloud;
  const status = token === null ? await api?.cloudSignInRemove?.(id) : await api?.cloudSignInSaveKey?.(id, token, name);
  return status && !status.unknown ? status.saved.find(row => row.id === id)?.saved : undefined;
}

const WORDS = {
  claude: {
    name: "Claude", plan: "Claude subscription", signUp: "https://claude.ai/login",
    off: "Setup tokens are off right now. Sign in on each Cloud computer.",
    again: { title: "Replace Cloud setup token", detail: "If your token expired, connect again." },
    replace: "Replace token", remove: "New chats won’t use this token. Separate computer sign-ins stay connected.",
    saved: "Setup token saved", waiting: "Waiting for Claude Code to connect…",
  },
  codex: {
    name: "ChatGPT", plan: "ChatGPT subscription", signUp: "https://chatgpt.com",
    off: "Saved ChatGPT sign-ins are off right now. Sign in on each Cloud computer.",
    again: { title: "Sign in to ChatGPT again", detail: `Renews the sign-in on all your ${BRAND.CLOUD_NAME} computers.` },
    replace: "Sign in again", remove: "Codex signs out of this account on every Cloud computer. Sign-ins you made on a computer stay connected.",
    saved: "ChatGPT connected", waiting: "Waiting for Codex to connect…",
  },
} as const;

type Props = {
  provider: PlanProvider; onboarding?: boolean; onSaved?: () => void;
  /** In a chat or a launch: the computer it runs on (`place` stays the same when it is renamed), the account it uses there, and its own sign-in. */
  computer?: string; place?: string | null; account?: string | null; signIn?: () => void; busy?: boolean;
};

/** Signs a Claude or ChatGPT subscription in for every Cloud computer, and lists what is saved. */
export function CloudPlanConnection(props: Props) {
  const owner = useAccountScope();
  const plan = useProviderPlan(props.provider);
  // While the switch is off, Settings still lets a person disconnect what is saved.
  if (!plan.enabled && (!(plan.saved || plan.accounts.length) || props.onboarding || props.signIn)) return null;
  return <Connection key={JSON.stringify([owner, props.place, props.account])} {...props} plan={plan} />;
}

export function CloudPlanConnections({ onboarding }: { onboarding?: boolean }) {
  const plans = useProviderPlans();
  return <>
    {onboarding && PLAN_PROVIDERS.some(provider => plans[provider].enabled)
      && <p className="ccc-intro">Connect your plan once, or decide in your first Cloud chat.</p>}
    {PLAN_PROVIDERS.map(provider => <CloudPlanConnection key={provider} provider={provider} onboarding={onboarding} />)}
  </>;
}

/** The sharing switch does not cover these sign-ins, so its Off text says what does. */
export function CloudPlanSharingNote() {
  const plans = useProviderPlans();
  const names = PLAN_PROVIDERS.filter(provider => savedPlanRuns(plans[provider])).map(provider => WORDS[provider].name);
  return names.length ? <> Your {names.join(" and ")} sign-in saved for all Cloud computers still works there. Use Disconnect to stop it.</> : null;
}

const refreshed = () => refreshProviderPlans().catch((cause: unknown) => console.warn("[cloud-plan] refresh failed", cause));

type Target = { id: CloudSignInId; name?: string; adding?: boolean };

function Connection({ provider, onboarding, computer, account, signIn, busy, onSaved, plan }: Props & { plan: ProviderPlanState }) {
  const { saved, accounts } = plan;
  const words = WORDS[provider];
  const main: Target = { id: providerPlanMainId(provider) };
  const forId = planAccountIdFor(provider, account) ?? main.id;
  const held = forId === main.id ? (saved ? { name: plan.name } : null) : accounts.find(row => row.id === forId) ?? null;
  const inChat: Target = forId === main.id ? main : { id: forId as CloudSignInId, name: held?.name };
  const [step, setStep] = useState<"start" | "setup" | "remove" | "saved">("start");
  const [target, setTarget] = useState(main);
  // Kept until it is used, so a code step closed and opened again shows the same code.
  const [newId, setNewId] = useState(() => newPlanAccountId(provider));
  const [error, setError] = useState("");
  const [serverError, setServerError] = useState("");
  const [notice, setNotice] = useState("");
  const [saving, setSaving] = useState(false);
  const inFlight = useRef(false);
  const mountedRef = useRef(true);
  const stepGenRef = useRef(0);
  useEffect(() => () => { mountedRef.current = false; }, []);
  const chat = Boolean(signIn);
  function go(next: typeof step, nextTarget: Target = main) {
    stepGenRef.current += 1;
    setError("");
    setServerError("");
    setNotice("");
    setTarget(nextTarget);
    setStep(next);
  }
  function finish(savedAs: string) {
    if (savedAs === newId) setNewId(newPlanAccountId(provider));
    const already = provider === "codex" && savedAs !== target.id;
    go(chat && !already ? "saved" : "start");
    if (already) setNotice(`This ChatGPT account was already connected. Its sign-in is renewed.${chat ? " To use it here, choose it in the model picker." : ""}`);
    // When a chat sign-in renewed a different slot, keep the card open so the user sees the model-picker hint instead of retrying the still-signed-out slot.
    if (!(chat && already)) onSaved?.();
  }
  /** Saves a token or, with null, disconnects. */
  async function submit(token: string | null, name?: string) {
    if (inFlight.current) return;
    const stamp = accountReadStamp();
    inFlight.current = true;
    setSaving(true);
    setError("");
    setServerError("");
    try {
      const next = await change(target.id, token, name);
      if (!mountedRef.current || !isAccountReadCurrent(stamp)) return;
      if (next !== (token !== null)) throw new Error("The account did not confirm the sign-in change.");
      // The change is confirmed. A read that fails now shows it on the next one.
      await refreshed();
      if (!mountedRef.current || !isAccountReadCurrent(stamp)) return;
      if (token === null) go("start");
      else finish(target.id);
    } catch (cause) {
      // The form's value never goes with the report.
      captureError(cause, { level: "warning", handled: true, fingerprint: ["cloud-plan", provider, token === null ? "remove" : "save"] });
      if (mountedRef.current) setServerError("Couldn’t confirm the change. Check your connection and try again.");
    } finally {
      inFlight.current = false;
      if (mountedRef.current) setSaving(false);
    }
  }
  const back = <button type="button" className="ccc-back" disabled={saving} onClick={() => go("start")}><ArrowLeft /> Back</button>;
  // A single Claude token has no name to list. A ChatGPT account has its email.
  // The tour only connects; Settings lists and manages.
  const listed = !onboarding && (accounts.length > 0 || (provider === "codex" && saved));
  const rows: (Target & { name: string; needsSignIn?: boolean })[] = [
    ...(saved ? [{ ...main, name: plan.name ?? words.name, needsSignIn: plan.needsSignIn }] : []),
    ...accounts.map(({ id, name, needsSignIn }) => ({ id: id as CloudSignInId, name, needsSignIn })),
  ];
  return <div className="ccc">
    {step === "saved" ? <div className="ccc-row" role="status"><CheckCircle weight="fill" /><div><b>{words.saved}</b><small>{words.waiting}</small></div></div>
    : step === "remove" ? <>
      <b>Disconnect <span data-ph-mask="">{target.name ?? words.name}</span> from {BRAND.CLOUD_NAME}?</b>
      <small>{words.remove}</small>
      <div className="ccc-row">{back}<button type="button" className="kit-btn" disabled={saving} onClick={() => void submit(null)}>Disconnect</button></div>
    </> : step === "setup" && provider === "codex" ? <>
      <div className="ccc-row">{back}<b>{target.adding ? "Add a ChatGPT account" : target.name || saved ? words.again.title : "Connect all Cloud computers"}</b></div>
      <CodexCode accountId={target.id} onDone={async savedAs => {
        const stamp = accountReadStamp();
        const gen = stepGenRef.current;
        await refreshed();
        if (mountedRef.current && stepGenRef.current === gen && isAccountReadCurrent(stamp)) finish(savedAs);
      }} />
    </> : step === "setup" ? <>
      <div className="ccc-row">{back}<b>{target.adding ? "Add a Claude account" : target.name ? `Replace ${target.name}’s token` : saved ? "Replace setup token" : "Connect all Cloud computers"}</b></div>
      <ClaudeTokenForm target={target} saving={saving} submitLabel={chat ? "Connect and continue" : "Save for Cloud"} setError={setError} onSubmit={submit} />
    </> : chat ? <>
      <b>Where should {inChat.name ?? (provider === "codex" ? "Codex" : "Claude")} stay signed in?</b>
      <button type="button" className="ccc-choice" disabled={busy} onClick={signIn}>
        <Desktop /><span><b>{busy ? "Connecting…" : "Only this computer"}</b><small>Sign in with {words.name} on {computer}. Other computers will ask separately.</small></span><CaretRight />
      </button>
      <button type="button" className="ccc-choice" disabled={busy} onClick={() => go("setup", inChat)}>
        <Cloud /><span><b>{held ? words.again.title : "All my " + BRAND.CLOUD_NAME + " computers"}</b>
        <small>{held ? words.again.detail : "Set up once. Skip sign-in on future Cloud computers."}</small></span><CaretRight />
      </button>
      <small>Personal computers keep their own sign-ins.</small>
      <button type="button" className="ccc-back" onClick={() => void openExternalUrl(words.signUp)}>New to {words.name}? Create an account ↗</button>
    </> : <>
      <div className="ccc-head">
        <ProviderLogo family={provider} size={22} />
        <div className="ccc-text"><b>{onboarding ? words.name : words.plan}</b>
          {!onboarding && <small>{!plan.enabled ? words.off : savedPlanRuns(plan) ? "On all your Cloud computers"
            : saved || accounts.length ? "Sign in again to use it on your Cloud computers." : "Sign in once for every Cloud computer."}</small>}</div>
        {onboarding && saved && !plan.needsSignIn ? <span className="ccc-done" role="status"><CheckCircle weight="fill" />Connected</span>
        : !listed && <>
          {plan.enabled && <button type="button" className={saved ? "ccc-back" : "kit-btn"} onClick={() => go("setup")}>{saved ? words.replace : "Connect"}</button>}
          {saved && !onboarding && <button type="button" className="ccc-back" onClick={() => go("remove")}>Disconnect</button>}
        </>}
      </div>
      {listed && <ul className="ccc-accounts">
        {rows.map(row => (
          <li key={row.id}><div className="ccc-text"><span className="ccc-name" title={row.name} data-ph-mask="">{row.name}</span>
            {row.needsSignIn ? <small className="ccc-ended">Sign-in ended</small> : row.id === main.id && rows.length > 1 ? <small>Default</small> : null}</div>
            {plan.enabled && <button type="button" className="ccc-back" onClick={() => go("setup", row)}>{words.replace}</button>}
            <button type="button" className="ccc-back" onClick={() => go("remove", row)}>Disconnect</button></li>))}
      </ul>}
      {plan.enabled && !onboarding && (saved ? accounts.length < MAX_PLAN_ACCOUNTS - 1 : accounts.length > 0)
        && <button type="button" className="ccc-back" onClick={() => go("setup", saved ? { id: newId, adding: true } : main)}>
          <Plus />{saved ? "Add another account" : "Connect your main account"}</button>}
    </>}
    {notice && <small role="status">{notice}</small>}
    {error && <small role="alert">{error}</small>}
    {serverError && (
      <Banner
        layout="inline"
        model={{
          id: `cloud-plan-error-${provider}`,
          tone: "error",
          title: serverError,
          report: { surface: "cloud_plan_connection", code: "cloud_plan_change_failed" },
        }}
      />
    )}
  </div>;
}

function ClaudeTokenForm({ target, saving, submitLabel, setError, onSubmit }: {
  target: Target; saving: boolean; submitLabel: string; setError: (message: string) => void; onSubmit: (token: string, name?: string) => void;
}) {
  const [copied, setCopied] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const command = "claude setup-token";
  function submit() {
    if (saving) return;
    const value = input.current?.value.trim() ?? "";
    const name = target.adding ? cloudClaudeAccountName(nameInput.current?.value) : null;
    if (target.adding && !name) {
      setError("Give this account a name of up to 40 characters.");
      nameInput.current?.focus();
      return;
    }
    if (!isClaudeSetupToken(value)) {
      setError("Paste the whole setup token from Terminal. API keys go in Providers.");
      return;
    }
    if (input.current) input.current.value = "";
    onSubmit(value, name ?? undefined);
  }
  return <>
    {target.adding && <div className="ccc-step"><span>1</span><div><b>Name this account</b>
      <div className="ccc-field"><input type="text" ref={nameInput} autoFocus maxLength={40} autoComplete="off" spellCheck={false}
        aria-label="Account name" placeholder="Work" disabled={saving} onKeyDown={event => event.stopPropagation()} /></div>
    </div></div>}
    <div className="ccc-step"><span>{target.adding ? 2 : 1}</span><div><b>Run this in Terminal on your computer</b>
      <div className="ccc-field"><code>{command}</code>
        <button type="button" onClick={async () => {
          try { await navigator.clipboard.writeText(command); setCopied(true); }
          catch (cause) {
            console.warn("[cloud-plan] copy failed", cause);
            setError("Select the command and copy it manually.");
          }
        }}><Copy />{copied ? "Copied" : "Copy"}</button></div>
      <small>{target.adding || target.name ? "Sign in with this Claude account" : "Sign in with Claude"} in your browser. Copy the token that appears in Terminal.</small>
    </div></div>
    <div className="ccc-step"><span>{target.adding ? 3 : 2}</span><div><b>Paste your setup token</b>
      <div className="ccc-field"><LockSimple /><input type="password" ref={input} data-ph-mask="" autoComplete="off" spellCheck={false}
        aria-label="Claude setup token" placeholder="Setup token" disabled={saving}
        onKeyDown={event => { event.stopPropagation(); if (event.key === "Enter") { event.preventDefault(); submit(); } }} /></div>
      <small>Encrypted for {BRAND.CLOUD_NAME} only. Never added to your messages.</small>
    </div></div>
    <button type="button" className="kit-btn kit-btn-primary" disabled={saving} onClick={submit}>{saving ? "Saving…" : submitLabel}</button>
  </>;
}

/** A code for ChatGPT's page, asked for when the step opens and read until ChatGPT answers. The account server keeps the sign-in. */
function CodexCode({ accountId, onDone }: { accountId: string; onDone: (savedAs: string) => void }) {
  const [code, setCode] = useState<CodexPlanSignIn | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const done = useRef(onDone);
  done.current = onDone;
  useEnterOpensSignInPage(root, code?.verificationUrl ?? null, code?.userCode ?? null, openExternalUrl);
  useEffect(() => {
    let timer: number | undefined;
    let over = false;
    let reading = false;
    let transientFailures = 0;
    let read: (() => Promise<void>) | null = null;
    const end = (message: string) => {
      over = true;
      setCode(null);
      setProblem(message);
    };
    setCode(null);
    setProblem(null);
    void (async () => {
      const started = await runAccountCall({ call: "codexSignInStart", accountId });
      if (over) return;
      if (!started?.ok) return end(started?.message ?? `Update ${BRAND.NAME} to connect ChatGPT here.`);
      const { signInId, intervalSec } = started.result;
      setCode(started.result);
      read = async () => {
        if (over || reading) return;
        reading = true;
        window.clearTimeout(timer);
        const answer = await runAccountCall({ call: "codexSignInStatus", accountId, signInId });
        reading = false;
        if (over) return;
        if (answer?.ok && answer.result.state === "done") {
          over = true;
          done.current(answer.result.accountId ?? accountId);
        } else if (answer?.ok && answer.result.state !== "waiting") {
          end(answer.result.message ?? "This code has expired.");
        } else if (answer && !answer.ok && [400, 401, 403, 404, 409, 410].includes(answer.status)) {
          end(answer.message);
        } else {
          // Not yet, or a transient read failure: back off boundedly on repeated network/5xx/429 failures.
          if (answer && !answer.ok) transientFailures += 1;
          else transientFailures = 0;
          const baseMs = Math.max(2, intervalSec) * 1000;
          const delayMs = transientFailures > 0 ? Math.min(30_000, baseMs * 2 ** Math.min(transientFailures - 1, 4)) : baseMs;
          timer = window.setTimeout(() => void read?.(), delayMs);
        }
      };
      timer = window.setTimeout(() => void read?.(), Math.max(2, intervalSec) * 1000);
    })();
    // Back from ChatGPT's page: look at once.
    const onFocus = () => void read?.();
    window.addEventListener("focus", onFocus);
    return () => {
      over = true;
      window.clearTimeout(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, [accountId, attempt]);
  return <div ref={root} className="ccc-code">
    {problem ? (
      <Banner
        layout="inline"
        model={{
          id: `codex-code-error-${accountId}`,
          tone: "error",
          title: problem,
          actions: [{ label: "Get a new code", onClick: () => setAttempt(value => value + 1) }],
          report: { surface: "cloud_plan_codex_code", code: "codex_device_code_failed" },
        }}
      />
    ) : !code ? <small role="status">Getting a code from ChatGPT…</small> : <>
      <SignInCodePanel url={code.verificationUrl} deviceCode={code.userCode} open={openExternalUrl} openLabel="Open ChatGPT" focusOpen
        hint="Sign in on ChatGPT’s page and enter this code. This finishes by itself." />
      <small>ChatGPT refuses the code? Turn on device code sign-in for Codex in ChatGPT › Settings › Security. In a workspace, an admin may have to allow it.</small>
    </>}
  </div>;
}
