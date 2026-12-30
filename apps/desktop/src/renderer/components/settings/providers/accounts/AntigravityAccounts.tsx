/**
 * The Accounts box of Antigravity, on the person's own computers and on an
 * awake cloud computer: its Google account, the Gemini API key and Agent
 * Platform. A computer uses one of them at a time.
 */
import { useEffect, useId, useState } from "react";
import { ArrowsClockwise, CaretDown, CircleNotch, Cloud, GoogleLogo, Key, Plus } from "@phosphor-icons/react";
import { BRAND } from "../../../../../shared/brand";
import type { ConnectionSelection } from "../../../../../shared/connectionPreferences";
import { cloudProviderKeyEligible, providerKeyEligible } from "../../../../../shared/types/apiCredentials";
import type { AntigravityAuthMethod, AntigravitySignInState } from "../../../../../shared/types/config";
import type { OpenProjectBinding, UsageSnapshot } from "../../../../../shared/types";
import { usePrefersReducedMotion } from "../../../../hooks/usePrefersReducedMotion";
import { ProviderPanel } from "../../providerSectionPrimitives";
import { useSettingsMachineScope } from "../../SettingsMachineScope";
import { confirmDialog } from "../../../ui/dialog";
import { Banner } from "../../../ui/notice/Banner";
import { UsageAccountRow } from "../../../usage/UsageAccountRow";
import { buildAccountRows, poolAccounts } from "../../../usage/usageLimitModel";
import { useUsageSnapshot } from "../../../usage/useUsageSnapshot";
import { SignOutHere } from "../computers/SignOutHere";
import { useSameTarget } from "../keys/ProviderApiKeySheet";
import type { ProviderKeyState, SavedProviderKey } from "../keys/useAccountProviderKeys";
import { signInMachineWords } from "../signInSheetParts";
import "../signInMethods.css";
import { AddApiKeyButton, ApiKeyAccountCard, ApiKeySuggestionCard, EnvironmentKeyCard, ExtraKeyCards, SignInCard, useApiKeySheet, useKeySuggestion } from "./ApiKeyAccountCard";
import { ACCOUNT_SOURCE, GOOGLE_ACCOUNT_ID, keyConnectionId } from "./connectionChoices";
import { ConnectionOffNote, ConnectionSwitch } from "./connectionParts";
import { ConnectionProblems, DefaultMismatch } from "./ConnectionRows";
import type { AgentPlatformInputs, AntigravitySignInFlow } from "./useAntigravitySignIn";
import { useHarnessConnections } from "./useHarnessConnections";

const METHOD_LABEL: Record<AntigravityAuthMethod, string> = {
  "oauth-personal": "Google account",
  // Antigravity no longer offers it; a computer that still has it says so.
  "oauth-business": "Gemini Enterprise (legacy)",
  "gemini-api-key": "Gemini API key",
  "agent-platform": "Agent Platform",
};

type Login = {
  signedIn: boolean;
  authUnknown?: boolean;
  effectiveMethod?: AntigravityAuthMethod | null;
  recordedMethod?: AntigravityAuthMethod | null;
  accountEmail?: string | null;
};

export const antigravityMethodOf = (login: Login): AntigravityAuthMethod | null =>
  (login.signedIn ? login.effectiveMethod ?? login.recordedMethod ?? "oauth-personal" : null);

/** What a computer's Antigravity is signed in with, in a word or an email. */
export function antigravityLoginSummary(login: Login): string {
  const method = antigravityMethodOf(login);
  if (!method) return login.authUnknown ? "Unknown" : "Not signed in";
  if (method === "gemini-api-key") return "API key";
  if (method === "agent-platform") return "Agent Platform";
  return login.accountEmail?.trim() || "Signed in";
}

/** The summary when the computer runs on a saved key that new chats can't start on by themselves; null when the usual one is right. */
export function antigravityKeySummary(login: Login, saved: SavedProviderKey | null): string | null {
  if (antigravityMethodOf(login) !== "gemini-api-key" || !saved?.here) return null;
  if (saved.rejectedAt) return "Key rejected";
  // Antigravity reports the key as its method when nothing else is signed in. A person picked it only if that is recorded.
  return saved.useWhenSignedOut || login.recordedMethod === "gemini-api-key" ? null : "Not signed in";
}

/** The saved reading of this computer's Google account. Never starts a new one. */
function GoogleUsage({ snapshot, email, pin }: { snapshot: UsageSnapshot | null; email: string | null; pin: OpenProjectBinding | null }) {
  const reducedMotion = usePrefersReducedMotion();
  const nowMs = Date.now();
  const key = email?.toLowerCase() ?? null;
  const account = snapshot?.accounts?.find((entry) => entry.provider === "antigravity" && !entry.notSignedInHere
    && (!key || !entry.email || entry.email.trim().toLowerCase() === key)) ?? null;
  const windows = (snapshot?.windows ?? []).filter((window) => window.provider === "antigravity"
    && (window.accountId ? window.accountId === account?.id : true));
  const row = account || windows.length ? buildAccountRows("antigravity", windows, poolAccounts(account ? [account] : []), nowMs)[0] : null;
  return row
    ? <UsageAccountRow row={row} pin={pin} fallbackEmail={email} nowMs={nowMs} reducedMotion={reducedMotion} hideIdentity />
    : <span className="ade-pv-signcard-note">No usage yet</span>;
}

function AgentPlatformForm({ state, where, busy, onConnect }: {
  state: AntigravitySignInState | null;
  where: string;
  busy: boolean;
  onConnect: (inputs: AgentPlatformInputs) => void;
}) {
  const id = useId();
  const [inputs, setInputs] = useState<AgentPlatformInputs>({
    project: state?.agentPlatform.project ?? "", location: state?.agentPlatform.location ?? "", apiKey: "",
  });
  const change = (patch: Partial<AgentPlatformInputs>) => setInputs((current) => ({ ...current, ...patch }));
  return (
    <form className="ade-sif" onSubmit={(event) => {
      event.preventDefault();
      if (busy) return;
      onConnect(inputs);
      change({ apiKey: "" });
    }}>
      <div className="ade-sif-field">
        <label className="ade-sif-label" htmlFor={`${id}-key`}>API key<span className="ade-sif-optional">Optional</span></label>
        <input id={`${id}-key`} type="password" className="ade-sif-input" data-code="true" autoComplete="off" spellCheck={false}
          placeholder="Paste your key" value={inputs.apiKey} onChange={(event) => change({ apiKey: event.target.value })} />
        <span className="ade-sif-hint">{`Saved on ${where} only. With no key, ${where} must be signed in to Google Cloud.`}</span>
      </div>
      <div className="ade-sif-field">
        <label className="ade-sif-label" htmlFor={`${id}-project`}>Google Cloud project<span className="ade-sif-optional">Optional with a key</span></label>
        <input id={`${id}-project`} className="ade-sif-input" autoComplete="off" spellCheck={false}
          placeholder="my-project" value={inputs.project} onChange={(event) => change({ project: event.target.value })} />
      </div>
      <div className="ade-sif-field">
        <label className="ade-sif-label" htmlFor={`${id}-location`}>Location<span className="ade-sif-optional">Optional with a key</span></label>
        <input id={`${id}-location`} className="ade-sif-input" autoComplete="off" spellCheck={false}
          placeholder="global or us-central1" value={inputs.location} onChange={(event) => change({ location: event.target.value })} />
      </div>
      <div className="ade-sif-row">
        <button type="submit" className="ade-sis-button" data-primary="true" disabled={busy}>Connect</button>
      </div>
    </form>
  );
}

export function AntigravityAccounts({ signIn, keys, onChanged }: {
  signIn: AntigravitySignInFlow;
  keys: ProviderKeyState;
  /** The sign-in or the key changed: the page's status reads again. */
  onChanged?: () => void;
}) {
  const { pin, isThisMachine, machineName, machineId } = useSettingsMachineScope();
  const where = signInMachineWords(isThisMachine, machineName);
  const { snapshot } = useUsageSnapshot({ pin, readSnapshot: true });
  const [platformOpen, setPlatformOpen] = useState(false);
  const [methodsOpen, setMethodsOpen] = useState(false);
  const { state, running, switching, unsupported, unreadable } = signIn;
  const inCloudLane = keys.place.kind === "cloud-computer";
  // Antigravity takes a Google account or a Gemini key only, so it has no rows for other saved connections.
  const connections = useHarnessConnections({ harness: "antigravity", machineKey: keys.place.whereKey, placeName: where });
  const keyId = keyConnectionId(keys.spec.store);
  const ownKey: ConnectionSelection = { source: keys.spec.store, id: keyId, ...(keys.storedKeyVersion ? { keyVersion: keys.storedKeyVersion } : {}) };
  const googleOff = !connections.enabled(GOOGLE_ACCOUNT_ID);

  /** After a key arrived or an account left: with nothing else signed in, the key is what chats use, unless it is for manual use only. */
  const sameTarget = useSameTarget(pin?.key ?? "");
  const settle = async (keyReady: boolean) => {
    if (!sameTarget()) return;
    const next = await signIn.recheck();
    if (!sameTarget()) return;
    onChanged?.();
    if (!inCloudLane && keyReady && next && !next.signedIn && !next.authUnknown) signIn.switchTo("gemini-api-key");
  };
  const keySheet = useApiKeySheet(keys, where, (here, automatic) => void settle(here && automatic));

  const suggestion = useKeySuggestion(keys, "antigravity", machineId);

  const method = state ? antigravityMethodOf(state) : null;
  // The new way is the card on top now, so the list of the others closes.
  useEffect(() => {
    setMethodsOpen(false);
    setPlatformOpen(false);
  }, [method]);
  const google = method === "oauth-personal" || method === "oauth-business";
  const email = state?.accountEmail?.trim() || null;
  const keyHere = keys.saved?.here === true;
  const keyAutomatic = keys.saved !== null && (inCloudLane
    ? keys.saved.where !== null && cloudProviderKeyEligible(keys.saved)
    : providerKeyEligible(keys.saved));
  // Picked by a person, not only reported because nothing else is signed in.
  const keyPicked = state?.recordedMethod === "gemini-api-key" && !inCloudLane;
  const keyInUse = inCloudLane ? keyHere && keyAutomatic
    : method === "gemini-api-key" && (!keyHere || (keys.saved !== null && providerKeyEligible(keys.saved, keyPicked)));
  const environmentKey = keys.environment[0] ?? null;
  const known = state !== null && !unsupported;
  const offers = (entry: AntigravityAuthMethod) => state?.supportedMethods?.includes(entry) ?? true;

  const addAccount = async () => {
    if (google && !(await confirmDialog({
      title: "Use another Google account?",
      message: `Antigravity keeps one Google account on each computer. The next sign-in replaces ${email ?? "the one"} on ${where}.`,
      confirmLabel: "Continue",
    }))) return;
    signIn.signIn("oauth-personal");
  };

  /** A person's own choice: the computer switches, and every picker shows the same default. */
  const choose = (next: "oauth-personal" | "gemini-api-key") => {
    signIn.switchTo(next, (result) => {
      if (inCloudLane || connections.lockedReason || antigravityMethodOf(result) !== next) return;
      void connections.makeDefault(next === "gemini-api-key" ? ownKey : { source: ACCOUNT_SOURCE.antigravity.id, id: GOOGLE_ACCOUNT_ID });
    });
  };
  const defaultId = keyInUse ? keyId : google ? GOOGLE_ACCOUNT_ID : null;
  const conflictingDefault = !inCloudLane && !!connections.savedDefault && connections.savedDefault.id !== defaultId;
  const defaultOff = known && defaultId !== null && !connections.enabled(defaultId);

  // A computer uses one sign-in at a time. The others are under "Change sign-in method".
  const keyCards = (
    <>
      <ApiKeyAccountCard
        keys={keys}
        connections={connections}
        inUse={keyInUse}
        busy={switching === "gemini-api-key"}
        blockedReason={running && switching !== "gemini-api-key" ? "Wait for the running sign-in to finish." : null}
        onSelect={known ? () => choose("gemini-api-key") : null}
        onManage={keySheet.open}
        onReplace={keySheet.replace}
        note="No quota for API key"
      />
      {!keyHere && !keys.loading && (method === "gemini-api-key" || environmentKey) ? (
        <EnvironmentKeyCard name="Gemini API key" envVar={environmentKey?.envVar ?? (inCloudLane ? null : "GEMINI_API_KEY")} tail={environmentKey?.maskedTail ?? null}
          inUse={keyInUse} detectedOnCloud={inCloudLane} off={!connections.enabled(keyId)}
          control={<ConnectionSwitch connections={connections} id={keyId} name="Gemini API key" />}
          note={<ConnectionOffNote connections={connections} id={keyId} />} />
      ) : null}
      <ExtraKeyCards keys={keys} connections={connections} placeName={where} onChanged={onChanged} />
    </>
  );
  const offersPlatform = offers("agent-platform");
  // DAEX Cloud's key is managed at the top of its tab, for every cloud computer at once.
  const offersNewKey = method !== "gemini-api-key" && !inCloudLane && !keyHere && !environmentKey && !keys.loading && !suggestion.shown;
  const otherMethods = !google || keyHere || environmentKey !== null || keys.extra.length > 0 || offersNewKey || offersPlatform;
  const platform = known && offersPlatform && !running ? (
    <div className="ade-pv-signin-more">
      {method === "agent-platform" ? null : (
        <button type="button" className="ade-pv-keysheet-link" aria-expanded={platformOpen} onClick={() => setPlatformOpen(!platformOpen)}>
          Use Agent Platform (Google Cloud) <CaretDown size={11} weight="bold" aria-hidden />
        </button>
      )}
      {platformOpen ? (
        <AgentPlatformForm state={state} where={where} busy={running} onConnect={(inputs) => {
          setPlatformOpen(false);
          signIn.signIn("agent-platform", inputs);
        }} />
      ) : null}
    </div>
  ) : null;
  return (
    <>
      <ProviderPanel title="Accounts" count={known && google ? 1 : undefined} bodyStyle={{ gap: 12 }} actions={unsupported ? null : (
        <>
          <button type="button" className="kit-btn" data-size="sm" disabled={!state || running} onClick={() => void addAccount()}>
            <Plus size={11} weight="bold" /> Add account
          </button>
          {inCloudLane ? null : <AddApiKeyButton keys={keys} offered={suggestion.shown} onOpen={keySheet.open} />}
        </>
      )}>
        {unsupported ? (
          <Banner layout="inline" model={{
            id: "antigravity-host-old", tone: "info",
            title: `Update ${BRAND.NAME} on ${where} to see and change its Antigravity sign-in.`,
          }} />
        ) : unreadable ? (
          <Banner layout="inline" model={{
            id: "antigravity-sign-in-check", tone: "warning",
            title: `Couldn't check the Antigravity sign-in on ${where}.`, detail: unreadable,
            actions: [{ label: "Try again", onClick: () => void signIn.recheck(), variant: "secondary" }],
          }} />
        ) : !state ? (
          <span className="ade-pv-signcard-note ade-pv-signin-line"><ArrowsClockwise size={12} className="animate-spin motion-reduce:animate-none" /> Reading accounts…</span>
        ) : null}
        {known && !method && state.authUnknown ? (
          <Banner layout="inline" model={{
            id: "antigravity-sign-in-unknown", tone: "info",
            title: `The Antigravity sign-in on ${where} is unknown.`,
            detail: "The computer's password store did not answer. You may already be signed in.",
            actions: [{ label: signIn.rechecking ? "Checking…" : "Re-check", onClick: () => void signIn.recheck(), variant: "secondary" }],
          }} />
        ) : null}
        {running && !signIn.watching && !switching ? (
          <div className="ade-ways-list ade-ways-static" role="status">
            <span className="ade-ways-well" aria-hidden><CircleNotch size={16} weight="bold" className="animate-spin motion-reduce:animate-none" /></span>
            <span className="ade-ways-text">
              <span className="ade-ways-name">A sign-in is running</span>
              <span className="ade-ways-line">{`It started on ${where}.`}</span>
            </span>
            <span className="ade-ways-acts">
              <button type="button" className="ade-sis-button" onClick={signIn.cancel}>Cancel</button>
              <button type="button" className="ade-sis-button" data-primary="true" onClick={signIn.watch}>Show it</button>
            </span>
          </div>
        ) : null}
        {signIn.error && !signIn.watching ? (
          <Banner layout="inline" model={{ id: "antigravity-sign-in-error", tone: "error", title: signIn.error }} />
        ) : !running && !signIn.watching && state?.phase === "failed" && state.message ? (
          <Banner layout="inline" model={{ id: "antigravity-sign-in-failed", tone: "error", title: state.message }} />
        ) : null}
        {keys.error ? (
          <Banner layout="inline" model={{
            id: "antigravity-key-read", tone: "warning", title: keys.error,
            actions: [keys.cloudReplacementId || keys.personalCloudAccess
              ? { label: "Cloud key settings", variant: "secondary", onClick: keySheet.replace }
              : { label: "Try again", variant: "secondary", onClick: () => void keys.reload() }],
          }} />
        ) : null}

        <ConnectionProblems connections={connections} />
        {known && !running && !switching && !keys.loading && !inCloudLane && (defaultId !== null || method === "agent-platform") ? (
          <DefaultMismatch connections={connections}
            current={defaultId === null ? null : defaultId === keyId ? ownKey : { source: ACCOUNT_SOURCE.antigravity.id, id: defaultId }}
            currentLabel={defaultId === null ? "Agent Platform" : defaultId === keyId ? "the Gemini API key" : "the Google account"}
            savedLabel={connections.savedDefault?.id === keyId ? "the Gemini API key" : connections.savedDefault?.id === GOOGLE_ACCOUNT_ID ? "the Google account" : null} />
        ) : null}
        {inCloudLane ? <span className="ade-pv-signcard-note">A switch here applies to every cloud computer.</span> : null}
        {defaultOff ? (
          <Banner layout="inline" model={{
            id: "antigravity-default-off", tone: "warning",
            title: `${defaultId === keyId ? "The Gemini API key" : "The Google account"} is the default, and it is off for new chats.`,
            detail: "New chats wait until you turn it on or choose another sign-in method.",
            actions: connections.lockedReason ? [] : [{ label: "Turn it on", variant: "secondary", busy: connections.saving, onClick: () => void connections.setEnabled(defaultId!, true) }],
          }} />
        ) : null}

        {known && !method && !keyInUse && !state.authUnknown && !running ? (
          <span className="ade-pv-signcard-note">{`Not signed in on ${where}. Add a Google account${inCloudLane ? "" : " or a Gemini API key"} to start chats.`}</span>
        ) : null}

        {known && method === "gemini-api-key" && !keyInUse && !keys.saved?.rejectedAt && !running && (!inCloudLane || keyHere) ? (
          <span className="ade-pv-signcard-note">{inCloudLane
            ? "Nothing is signed in for new chats. Add a Google account, or turn on the key for new Cloud chats above."
            : "Nothing is signed in for new chats. Choose the key, or add a Google account."}</span>
        ) : null}

        <div className="ade-pv-signcards">
          {known && google ? (
            <SignInCard
              layout="card"
              name={email ?? (signIn.readingEmail ? "Reading the account…" : "Google account")}
              mask={email !== null}
              icon={<GoogleLogo size={14} weight="bold" aria-hidden />}
              inUse={!keyInUse && !googleOff && !conflictingDefault}
              muted={googleOff}
              badge={keyInUse || conflictingDefault ? null : googleOff ? "Default is off" : "Default"}
              badgeTone={googleOff ? "warning" : "accent"}
              tags={method === "oauth-business" ? <span className="kit-tag">{METHOD_LABEL[method]}</span> : undefined}
              actions={(
                <>
                  <button type="button" className="kit-btn" data-size="sm" disabled={running} onClick={() => signIn.signIn("oauth-personal")}>Sign in again</button>
                  <SignOutHere provider="antigravity" label="Antigravity" onDone={() => void settle(keyHere && keyAutomatic)} />
                </>
              )}
            >
              <GoogleUsage snapshot={snapshot} email={email} pin={pin} />
              {googleOff ? <ConnectionOffNote connections={connections} id={GOOGLE_ACCOUNT_ID} /> : null}
              <div className="ade-cx-foot"><ConnectionSwitch connections={connections} id={GOOGLE_ACCOUNT_ID} name={email ?? "Google account"} /></div>
            </SignInCard>
          ) : null}
          {method === null || method === "gemini-api-key" ? keyCards : null}
          {known && method === "agent-platform" ? (
            <SignInCard
              name="Agent Platform"
              icon={<Cloud size={14} aria-hidden />}
              inUse={!keyInUse && !conflictingDefault}
              badge={keyInUse || conflictingDefault ? null : "Default"}
              tags={(
                <>
                  {state.agentPlatform.project ? <span className="kit-tag" data-ph-mask="">{state.agentPlatform.project}</span> : null}
                  {state.agentPlatform.location ? <span className="kit-tag">{state.agentPlatform.location}</span> : null}
                  <span className="ade-pv-signcard-note">No quota for Agent Platform</span>
                </>
              )}
              actions={<button type="button" className="kit-btn" data-size="sm" aria-expanded={platformOpen} disabled={running} onClick={() => setPlatformOpen(!platformOpen)}>Edit</button>}
            />
          ) : null}
          {suggestion.shown ? (
            <ApiKeySuggestionCard keys={keys} onDismiss={suggestion.dismiss} placeName={where} onManage={keySheet.open} onAdded={() => void settle(keyAutomatic)} />
          ) : null}
        </div>

        {method === "agent-platform" || (known && method === null) ? platform : null}
        {known && method && otherMethods ? (
          <div className="ade-pv-signin-more">
            <button type="button" className="ade-pv-keysheet-link" aria-expanded={methodsOpen} onClick={() => setMethodsOpen(!methodsOpen)}>
              Change sign-in method <CaretDown size={11} weight="bold" aria-hidden />
            </button>
            {methodsOpen ? (
              <>
                <div className="ade-pv-signcards">
                  {google ? null : (
                    <SignInCard
                      name={email ?? "Google account"}
                      mask={email !== null}
                      icon={<GoogleLogo size={14} weight="bold" aria-hidden />}
                      busy={switching === "oauth-personal"}
                      muted={googleOff}
                      blockedReason={googleOff ? "Turn it on to make it the default."
                        : running && switching !== "oauth-personal" ? "Wait for the running sign-in to finish." : null}
                      reasonSaid={googleOff}
                      onSelect={() => choose("oauth-personal")}
                      tags={<span className="ade-pv-signcard-note">{`Uses the account saved on ${where}, or opens Google's page.`}</span>}
                      actions={<ConnectionSwitch connections={connections} id={GOOGLE_ACCOUNT_ID} name={email ?? "Google account"} />}
                    >
                      {googleOff ? <ConnectionOffNote connections={connections} id={GOOGLE_ACCOUNT_ID} /> : null}
                    </SignInCard>
                  )}
                  {method === "gemini-api-key" ? null : keyCards}
                  {offersNewKey ? (
                    <SignInCard
                      name="Gemini API key"
                      icon={<Key size={14} aria-hidden />}
                      tags={<span className="ade-pv-signcard-note">Billed to your Gemini API account</span>}
                      actions={<button type="button" className="kit-btn" data-size="sm" onClick={keySheet.open}>Add API key</button>}
                    />
                  ) : null}
                </div>
                {method === "agent-platform" ? null : platform}
              </>
            ) : null}
          </div>
        ) : null}
        <p className="ade-sif-hint">{`Other apps that use Antigravity on ${where} share its Google sign-in.`}</p>
      </ProviderPanel>
      {signIn.sheet}
      {keySheet.element}
    </>
  );
}
