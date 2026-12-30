import { useMemo, useRef, useState } from "react";
import { CheckCircle, Key, Trash, WarningCircle } from "@phosphor-icons/react";
import type { AiApiKeyVerificationResult } from "../../../shared/types";
import type { OpenCodeProviderAuthMethod } from "../../../shared/types/config";
import { confirmDialog, type DialogAction } from "../ui/dialog";
import { Banner } from "../ui/notice/Banner";
import { useSettingsMachineScope } from "./SettingsMachineScope";
import { SignInMethodRows, type SignInMethodRow } from "./providers/SignInMethodRows";
import {
  OpenCodeAccountsSection,
  OpenCodeBlockers,
  OpenCodeCloudLoginForm,
  openCodeBlockedReason,
  scrollToError,
  useOpenCodeAccounts,
  useOpenCodeCloudLogin,
} from "./providers/opencode/OpenCodeAccounts";
import {
  OpenCodeSheet,
  OpenCodeSignInBody,
  openCodeSignInFooter,
  useOpenCodePlace,
} from "./providers/opencode/OpenCodeSignInSheet";
import { useOpenCodeHostSignIn } from "./providers/opencode/openCodeHostSignIn";
import { openCodeMethodRows, providerPossessive } from "./providers/opencode/openCodeMethods";
import { useOpenCodeSignIn } from "./providers/opencode/useOpenCodeSignIn";
import { signInMachineWords } from "./providers/signInSheetParts";
import { useSuccessHold } from "./providers/signInSheetFrame";
import { isImeComposing } from "../../lib/imeComposition";
import { plainErrorText } from "../../lib/plainError";
import { isWebClientMode } from "../../lib/webClientMode";
import { BRAND } from "../../../shared/brand";

export type OpenCodeProviderDetail = {
  id: string;
  name: string;
  methods: OpenCodeProviderAuthMethod[];
  connected: boolean;
  /** OpenCode holds a login for it. `connected` alone can mean free models. */
  signedIn?: boolean;
  hasKey: boolean;
  modelCount?: number;
  /** Non-secret environment variable names advertised by OpenCode. */
  envVars?: string[];
  /** Non-secret source of an API credential visible to ADE. */
  credentialSource?: ApiKeySource;
  /** True only when ADE has a provider-native API-key verifier. */
  verificationSupported?: boolean;
  /** Legacy singular field kept for ADE's curated provider rows. */
  envVar?: string;
  placeholder?: string;
};

/** `host`: a key an SDK host supplied for this run, held in memory only. */
export type ApiKeySource = "config" | "env" | "store" | "host";

/**
 * The open detail view's row. It outlives a refresh that briefly drops it, so
 * the dialog, and any sign-in running inside it, is not unmounted.
 */
export function useOpenCodeProviderDetail(
  detailProviderId: string | null,
  catalog: readonly OpenCodeProviderDetail[],
): OpenCodeProviderDetail | null {
  const lastRef = useRef<OpenCodeProviderDetail | null>(null);
  const provider = useMemo(() => {
    if (!detailProviderId) return null;
    const found = catalog.find((p) => p.id === detailProviderId);
    if (found) return found;
    return lastRef.current?.id === detailProviderId ? lastRef.current : null;
  }, [detailProviderId, catalog]);
  lastRef.current = provider;
  return provider;
}

/** They also take a key, so a list of ways that did not load would hide the account sign-in without a word. */
const SIGNS_IN_WITH_ACCOUNT = new Set(["openai", "xai"]);

/** "`A` and `B`": the names OpenCode reads a key from. */
function EnvNames({ names }: { names: readonly string[] }) {
  return (
    <>
      {names.map((name, index) => (
        <span key={name}>
          {index === 0 ? null : index === names.length - 1 ? " and " : ", "}
          <code>{name}</code>
        </span>
      ))}
    </>
  );
}

/** Where a key this sheet did not save comes from, and so where it is changed. */
function outsideKeyWords(source: ApiKeySource, machineLabel: string): string {
  if (source === "host") return "Given by the app that runs this session. It is not saved.";
  return source === "env"
    ? `Set in the environment on ${machineLabel}. Change or remove it there.`
    : `Set in the OpenCode config on ${machineLabel}. Change or remove it there.`;
}

function KeyForm({
  providerName,
  placeholder,
  envVars,
  replacing,
  onSave,
  onCancel,
}: {
  providerName: string;
  placeholder: string;
  envVars: readonly string[];
  replacing: boolean;
  /** Rejects with the sentence to show when the key is refused. */
  onSave: (key: string) => Promise<void>;
  onCancel: () => void;
}) {
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    const key = value.trim();
    if (!key || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onSave(key);
    } catch (err) {
      setError(plainErrorText(err, `${BRAND.NAME} couldn't save that key.`));
      setBusy(false);
    }
  };
  return (
    <div className="ade-sif" style={{ gap: 8 }}>
      <div className="ade-sif-row">
        <input
          autoFocus
          type="password"
          className="ade-sif-input"
          data-code="true"
          aria-label={`${providerName} API key`}
          aria-invalid={error ? true : undefined}
          value={value}
          placeholder={placeholder}
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => {
            setValue(event.target.value);
            setError(null);
          }}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || isImeComposing(event)) return;
            event.preventDefault();
            void save();
          }}
        />
        <button type="button" className="ade-sis-button" data-primary="true" disabled={busy || !value.trim()} onClick={() => void save()}>
          {busy ? "Saving…" : "Save key"}
        </button>
        {replacing ? (
          <button type="button" className="ade-sis-button" disabled={busy} onClick={onCancel}>Cancel</button>
        ) : null}
      </div>
      {error ? (
        <div className="ade-sif-error" role="alert"><WarningCircle size={14} weight="fill" aria-hidden />{error}</div>
      ) : envVars.length > 0 ? (
        <span className="ade-sif-hint">OpenCode also reads <EnvNames names={envVars} /> from the environment.</span>
      ) : null}
    </div>
  );
}

export function OpenCodeProviderDetailModal({
  provider,
  keySource,
  verification,
  verifying,
  authMethodsError,
  onClose,
  onAccountsChanged,
  onRetryAuthMethods,
  onSaveKey,
  onDeleteKey,
  onVerifyKey,
}: {
  provider: OpenCodeProviderDetail;
  keySource?: ApiKeySource;
  verification?: AiApiKeyVerificationResult;
  verifying?: boolean;
  /** When set, OpenCode auth-method discovery failed (SuperGrok / ChatGPT OAuth may be missing). */
  authMethodsError?: string | null;
  onClose: () => void;
  /** A new sign-in, a switch, a rename or a sign-out of one account. */
  onAccountsChanged: () => void;
  onRetryAuthMethods?: () => void;
  onSaveKey: (key: string) => Promise<void>;
  onDeleteKey: () => Promise<void>;
  onVerifyKey: () => Promise<void>;
}) {
  const { hasKey } = provider;
  const signInTarget = useMemo(
    () => ({ providerId: provider.id, providerName: provider.name, methods: provider.methods }),
    [provider.id, provider.methods, provider.name],
  );
  const hasOauth = signInTarget.methods.some((method) => method.type === "oauth");
  const canSignIn = hasOauth || signInTarget.methods.some((method) => method.type === "cloud");
  // A Google sign-in an OpenCode add-on offers through the Antigravity or
  // Gemini CLI login (`isHiddenGoogleAddonOAuth`): said once, never offered.
  const hasHiddenSignIn = signInTarget.methods.some((method) => method.type === "hidden");
  // Logins live on the computer this Settings page is showing.
  const { pin, machineName, isThisMachine } = useSettingsMachineScope();
  const machineLabel = signInMachineWords(isThisMachine, machineName);
  const hostSignIn = useOpenCodeHostSignIn(signInTarget.providerId);
  const accountsState = useOpenCodeAccounts(signInTarget.providerId, pin);
  const { accounts, reload: reloadAccounts } = accountsState;
  // An older DAEX there cannot check that no session runs before a change, so nothing changes until it is updated.
  const updateFirst = accountsState.unsupported ? `Update ${BRAND.NAME} on ${machineLabel} first.` : null;
  /** The computer did not say yet what it can do. */
  const firstRead = accountsState.loading && !accountsState.ready && !accountsState.error;
  // A chat or a terminal that runs on the provider keeps the account that pays.
  const held = updateFirst ?? openCodeBlockedReason(accountsState.blockers);
  const envVars = provider.envVars?.length ? provider.envVars : provider.envVar ? [provider.envVar] : [];
  // Prefer live OpenCode auth methods when present. Fall back to the known
  // env-key catalog only when OpenCode has not advertised methods yet (or only
  // OAuth was advertised for a dual-auth provider we also list in API_KEY_PROVIDERS).
  const supportsKey = provider.methods.some((method) => method.type === "api") || envVars.length > 0;
  // DAEX Web has no key check to run.
  const canVerify = !isWebClientMode() && provider.verificationSupported === true;
  const outsideKey = keySource === "env" || keySource === "config" || keySource === "host";
  // Connected OpenCode sessions (OAuth or key mirrored into OpenCode) must always
  // offer Disconnect, even when auth-method discovery failed and methods[] is
  // empty.
  const canDisconnect = keySource !== "env" && keySource !== "config" && (provider.connected || keySource === "store");
  // A provider with free models is usable before any sign-in. With a sign-in
  // on offer, "signed in" is claimed only for a real login or key.
  const signedIn = hasOauth ? provider.signedIn === true || hasKey : provider.connected;
  /** A login with no account row: an older DAEX there, or its accounts could not be read. */
  const plainLogin = accounts.length === 0 && signedIn && (provider.signedIn === true || !hasKey);
  /** Signed in, and the first read of which accounts is on its way. */
  const readingAccounts = plainLogin && accountsState.loading;

  const [view, setView] = useState<"home" | "add" | "cloud">("home");
  // Only a key to give: its field is open from the start.
  const [editingKey, setEditingKey] = useState(!canSignIn && supportsKey && !hasKey);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Read out, not drawn: the sheet already shows the result, and a toast would cover its buttons. */
  const [spoken, setSpoken] = useState("");

  const changed = () => {
    void reloadAccounts();
    onAccountsChanged();
  };
  // Refused because a session started since the last read: go back to the list, which names it.
  const showBlockers = () => {
    setView("home");
    void reloadAccounts();
  };
  const signIn = useOpenCodeSignIn({ target: signInTarget, onConnected: changed, onBlocked: showBlockers });
  const cloudLogin = useOpenCodeCloudLogin({
    ...signInTarget,
    pin,
    onAdded: () => {
      setView("home");
      setSpoken(`${provider.name} connected`);
      changed();
    },
    onBlocked: showBlockers,
  });
  const flowOpen = signIn.stage !== "idle";
  const { leave } = signIn;
  const toHome = () => {
    leave();
    setView("home");
  };
  useSuccessHold(signIn.stage === "done" ? "done" : "form", toHome);

  const askToRemove = (what: "key" | "login") => {
    void confirmDialog(what === "key"
      ? {
          title: `Delete the ${provider.name} key?`,
          message: `${BRAND.NAME} on ${machineLabel} forgets it. To use it again, you paste it again.`,
          confirmLabel: "Delete",
          destructive: true,
        }
      : {
          title: accounts.length > 1 ? `Sign out of all ${accounts.length} accounts?` : `Sign out of ${provider.name}?`,
          message: `OpenCode on ${machineLabel} stops using ${provider.name} until you sign in again.${
            keySource === "store" ? " The saved key is deleted too." : ""}`,
          confirmLabel: "Sign out",
          destructive: true,
        }).then((ok) => {
      if (ok) void remove(what);
    });
  };

  const checkKey = async () => {
    setError(null);
    try {
      await onVerifyKey();
    } catch (err) {
      setError(plainErrorText(err, `${BRAND.NAME} couldn't check that key.`));
    }
  };

  const remove = async (what: "key" | "login") => {
    setBusy(true);
    setError(null);
    setSpoken("");
    try {
      await onDeleteKey();
      setSpoken(what === "key" ? `${provider.name} key deleted` : `Signed out of ${provider.name}`);
      await reloadAccounts();
    } catch (err) {
      setError(plainErrorText(err, `${BRAND.NAME} couldn't remove that.`));
      // It may have been refused for a session that just started.
      void reloadAccounts();
    } finally {
      setBusy(false);
    }
  };

  // ── The ways to sign in ──
  const ways = openCodeMethodRows({
    ...signInTarget,
    hostSignIn,
    machineLabel,
    disabled: busy || firstRead,
    onPick: (index) => {
      setEditingKey(false);
      if (signInTarget.methods[index]?.type === "cloud") {
        setSpoken("");
        cloudLogin.open(index);
        setView("cloud");
      } else {
        signIn.pick(index);
      }
    },
  });
  const keyForm = (
    <KeyForm
      providerName={provider.name}
      placeholder={provider.placeholder ?? "Paste your key"}
      envVars={envVars}
      replacing={hasKey}
      onSave={async (key) => {
        setSpoken("");
        try {
          await onSaveKey(key);
        } catch (err) {
          void reloadAccounts();
          throw err;
        }
        setSpoken(`${provider.name} key saved`);
        setEditingKey(false);
      }}
      onCancel={() => setEditingKey(false)}
    />
  );
  // The banner above says which computer to update, so the rows are short.
  const rowHeld = updateFirst ? "Needs the update" : held;
  const addKeyRow: SignInMethodRow | null = supportsKey && !hasKey
    ? {
        id: "key",
        icon: <Key size={17} />,
        name: accounts.length > 0 ? "API key instead" : "API key",
        line: accounts.length > 0
          ? "Used only while no account is signed in."
          : `Paste a key you made on ${providerPossessive(provider.name)} site.`,
        blocked: rowHeld,
        body: keyForm,
        open: editingKey && !held,
        disabled: busy,
        onPick: () => setEditingKey((open) => !open),
      }
    : null;
  const holdRow = (row: SignInMethodRow): SignInMethodRow => (rowHeld && !row.blocked ? { ...row, blocked: rowHeld } : row);
  const wayRows = ways.rows.map(holdRow);
  const moreRows = ways.more.map(holdRow);
  // Rows that wait for a moment keep their place. Ways that never work from here go last.
  const usable = ways.rows.filter((row) => !row.blocked).map(holdRow);
  const blocked = ways.rows.filter((row) => row.blocked);
  /** The suggested way carries the one filled button, until a key field has it. */
  const lead = (rows: SignInMethodRow[], action: string): SignInMethodRow[] =>
    rows.map((row, index) => (index === 0 && !row.blocked && !editingKey ? { ...row, action } : row));
  const signInRows = lead([...usable, ...(addKeyRow ? [addKeyRow] : []), ...blocked], usable.length > 0 ? "Sign in" : "Add key");

  const keyRefused = canVerify && !verifying && verification?.ok === false;
  const keyLine = verifying && canVerify
    ? "Checking the key…"
    : keyRefused
      ? verification?.message || "The key does not work."
      : keySource && outsideKey
        ? outsideKeyWords(keySource, machineLabel)
        : accounts.length > 0
          ? "Saved. Not used while an account is signed in."
          : canVerify && verification?.ok
            ? "The key works."
            : `Saved in ${BRAND.NAME} on ${machineLabel}.`;

  // Deleting the key goes through the same call as "Sign out of all", so it
  // would take the accounts with it.
  const deleteKeyBlocked = held ?? (accounts.length > 0 ? "This also signs out every account. Use Sign out below." : null);

  const savedKey = supportsKey && hasKey ? (
    <section className="ade-oc-acct" aria-label={`${provider.name} API key`}>
      {accounts.length > 0 ? <header className="ade-oc-acct-head"><h3 className="ade-oc-label">API key</h3></header> : null}
      <ul className="ade-ways-list">
        <li>
          <div className="ade-oc-acct-row ade-oc-key-row">
            <span className="ade-ways-well" data-tone={keyRefused ? "crit" : accounts.length > 0 ? "plain" : "ok"} aria-hidden><Key size={17} /></span>
            <div className="ade-ways-text" aria-live="polite">
              <div className="ade-ways-name">
                API key
                {canVerify && verification && !verifying
                  ? <span className="ade-ways-tag" data-tone={verification.ok ? undefined : "crit"}>{verification.ok ? "Works" : "Refused"}</span>
                  : null}
              </div>
              <div className="ade-ways-line" data-tone={keyRefused ? "crit" : undefined}>{keyLine}</div>
              {outsideKey && envVars.length > 0 && keySource === "env" ? <div className="ade-ways-line"><EnvNames names={envVars} /></div> : null}
            </div>
            <div className="ade-oc-acct-actions">
              {canVerify ? (
                <button type="button" className="ade-sis-button ade-oc-acct-use" disabled={busy || verifying} onClick={() => void checkKey()}>Check</button>
              ) : null}
              {outsideKey ? null : (
                <>
                  <button
                    type="button"
                    className="ade-sis-button ade-oc-acct-use"
                    disabled={busy || editingKey}
                    aria-disabled={held ? true : undefined}
                    title={held ?? undefined}
                    onClick={held ? undefined : () => setEditingKey(true)}
                  >
                    Replace
                  </button>
                  <button
                    type="button"
                    className="kit-icon-btn ade-oc-acct-signout"
                    disabled={busy}
                    aria-disabled={deleteKeyBlocked ? true : undefined}
                    aria-label={deleteKeyBlocked ? `Delete the ${provider.name} key. ${deleteKeyBlocked}` : `Delete the ${provider.name} key`}
                    title={deleteKeyBlocked ?? "Delete"}
                    onClick={deleteKeyBlocked ? undefined : () => askToRemove("key")}
                  >
                    <Trash size={14} />
                  </button>
                </>
              )}
            </div>
          </div>
          {editingKey && !outsideKey ? <div className="ade-oc-key-body">{keyForm}</div> : null}
        </li>
      </ul>
    </section>
  ) : null;

  // ── The views ──
  const blockersList = (
    <OpenCodeBlockers
      blockers={accountsState.blockers}
      providerName={provider.name}
      machineName={machineLabel}
      checking={accountsState.loading}
      onCheckAgain={() => void reloadAccounts()}
    />
  );
  const place = useOpenCodePlace();
  const models = typeof provider.modelCount === "number"
    ? `${provider.modelCount} model${provider.modelCount === 1 ? "" : "s"} in OpenCode${isThisMachine ? "" : ` on ${machineName}`}`
    : null;
  const asksToSignIn = canSignIn && !signedIn && accounts.length === 0;

  let title = asksToSignIn ? `Sign in to ${provider.name}` : signedIn || hasKey || accounts.length > 0 ? provider.name : `Connect ${provider.name}`;
  let status: string | null = null;
  let actions: DialogAction[];
  let body: React.ReactNode;
  if (flowOpen) {
    title = `Sign in to ${provider.name}`;
    ({ status, actions } = openCodeSignInFooter(signIn, { back: "Back", onBack: toHome }));
    body = <OpenCodeSignInBody signIn={signIn} />;
  } else if (view === "cloud") {
    title = `Sign in to ${provider.name}`;
    status = cloudLogin.busy ? "Adding the login…" : null;
    actions = [
      { label: "Back", onClick: () => setView(accounts.length > 0 ? "add" : "home"), disabled: cloudLogin.busy, variant: "secondary" },
      { label: "Add login", onClick: cloudLogin.submit, disabled: !cloudLogin.canSubmit, variant: "solid" },
    ];
    body = <OpenCodeCloudLoginForm login={cloudLogin} machineName={machineLabel} />;
  } else if (view === "add") {
    title = `Add ${/^[aeiou]/iu.test(provider.name) ? "an" : "a"} ${provider.name} account`;
    actions = [{ label: "Back", onClick: () => setView("home"), variant: "secondary" }];
    body = (
      <div className="ade-oc-home">
        {blockersList}
        <p className="ade-oc-intro">
          {`After you sign in, this account pays for ${provider.name} models on ${machineLabel}. You can switch back.`}
        </p>
        <SignInMethodRows label={title} rows={lead(wayRows, "Sign in")} more={moreRows} />
      </div>
    );
  } else {
    actions = [
      // A lone account has its own sign-out in its row. With a key behind it, only this one removes both.
      ...(canDisconnect && !held && !readingAccounts && (accounts.length > 1 || (accounts.length === 1 && hasKey) || plainLogin)
        ? [{
            label: accounts.length > 1 ? "Sign out of all" : "Sign out",
            ariaLabel: `${accounts.length > 1 ? "Sign out of all accounts for" : "Sign out of"} ${provider.name}`,
            onClick: () => askToRemove("login"),
            disabled: busy,
            variant: "secondary" as const,
          }]
        : []),
      { label: signedIn || hasKey || accounts.length > 0 ? "Done" : "Close", onClick: onClose, variant: "secondary" },
    ];
    body = (
      <div className="ade-oc-home">
        {error ? <div ref={scrollToError}><Banner layout="inline" model={{ id: "opencode-provider-error", tone: "error", title: error }} /></div> : null}
        {blockersList}
        {authMethodsError && !updateFirst && !hasOauth && !hasKey && (provider.connected || !supportsKey || SIGNS_IN_WITH_ACCOUNT.has(provider.id)) ? (
          <Banner
            layout="inline"
            model={{
              id: "opencode-auth-methods-warning",
              tone: "warning",
              title: "Couldn't load the ways to sign in.",
              detail: supportsKey ? `${authMethodsError} Until then, only an API key works.` : authMethodsError,
              actions: onRetryAuthMethods
                ? [{ label: "Try again", ariaLabel: "Retry sign-in methods", onClick: onRetryAuthMethods, variant: "secondary" }]
                : undefined,
            }}
          />
        ) : null}
        {accounts.length === 0 && (updateFirst || (accountsState.error && !accountsState.loading)) ? (
          <Banner
            layout="inline"
            model={{
              id: `opencode-accounts-load-${signInTarget.providerId}`,
              tone: "warning",
              title: updateFirst
                ? `Update ${BRAND.NAME} on ${machineLabel} to change this.`
                : `Could not load ${signInTarget.providerName} accounts on ${machineLabel}.`,
              actions: [{
                label: accountsState.loading ? "Checking…" : updateFirst ? "Check again" : "Retry",
                onClick: () => void reloadAccounts(), disabled: accountsState.loading, variant: "secondary",
              }],
            }}
          />
        ) : null}
        {provider.connected && !signedIn && accounts.length === 0 && !updateFirst ? (
          <p className="ade-oc-intro">Free models work now. Sign in for the paid ones.</p>
        ) : null}
        <OpenCodeAccountsSection
          providerId={signInTarget.providerId}
          providerName={signInTarget.providerName}
          machineName={machineLabel}
          pin={pin}
          state={accountsState}
          lastSignOutBlocked={!hasKey ? null
            : outsideKey ? "The other key would pay instead. Remove that key first."
              : "The saved key would pay instead. Use Sign out below to remove both."}
          onAddAccount={canSignIn ? () => setView("add") : null}
          onChanged={onAccountsChanged}
        />
        {readingAccounts ? <p className="ade-oc-intro" role="status">Reading the accounts…</p> : plainLogin ? (
          <ul className="ade-ways-list" aria-label={`${provider.name} sign-in`}>
            <li className="ade-oc-acct-row">
              <span className="ade-ways-well" data-tone="ok" aria-hidden><CheckCircle size={18} weight="fill" /></span>
              <div className="ade-ways-text">
                <div className="ade-ways-name">Signed in</div>
                <div className="ade-ways-line">
                  {outsideKey && keySource ? outsideKeyWords(keySource, machineLabel) : `OpenCode on ${machineLabel} keeps this sign-in.`}
                </div>
              </div>
            </li>
          </ul>
        ) : null}
        {savedKey}
        {readingAccounts ? null : accounts.length > 0
          ? addKeyRow ? <SignInMethodRows label={`${provider.name} API key`} rows={[addKeyRow]} /> : null
          : plainLogin
            ? (
              <SignInMethodRows
                label={`Other ways into ${provider.name}`}
                rows={[...usable.map((row) => ({ ...row, name: `${row.name} again` })), ...(addKeyRow ? [addKeyRow] : []), ...blocked]}
                more={moreRows}
              />
            )
            : <SignInMethodRows label={`Ways to sign in to ${provider.name}`} rows={signInRows} more={moreRows} />}
        {hasHiddenSignIn ? (
          <p className="ade-oc-intro">
            {`Google sign-in through OpenCode add-ons is hidden in ${BRAND.NAME}: Google's Antigravity terms don't allow other apps to use that login. Use a Gemini API key instead.`}
          </p>
        ) : null}
        {!canSignIn && !supportsKey && !hasHiddenSignIn && !plainLogin ? (
          <p className="ade-oc-intro">
            OpenCode has no way to sign in to this provider yet. Refresh the catalog on the OpenCode page, or try again later.
          </p>
        ) : null}
      </div>
    );
  }

  return (
    <OpenCodeSheet
      providerId={provider.id}
      providerName={provider.name}
      title={title}
      place={flowOpen || view !== "home" || !models ? place : models}
      viewKey={flowOpen ? signIn.stage : view}
      turn={signIn.stage === "done"}
      status={status}
      actions={actions}
      onClose={onClose}
    >
      {body}
      <span className="sr-only" role="status">{spoken}</span>
    </OpenCodeSheet>
  );
}
