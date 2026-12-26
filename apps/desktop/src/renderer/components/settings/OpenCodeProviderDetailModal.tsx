import { useMemo, useRef, useState } from "react";
import { CheckCircle, Key, Trash, WarningCircle } from "@phosphor-icons/react";
import type { AiApiKeyVerificationResult } from "../../../shared/types";
import type { OpenCodeProviderAuthMethod } from "../../../shared/types/config";
import { openCodeSignInViaProvider } from "../../../shared/opencodeProviders";
import { confirmDialog, type DialogAction } from "../ui/dialog";
import { Banner } from "../ui/notice/Banner";
import { useSettingsMachineScope } from "./SettingsMachineScope";
import { SignInMethodRows, type SignInMethodRow } from "./providers/SignInMethodRows";
import {
  OpenCodeAccountsSection,
  OpenCodeCloudLoginForm,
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

/** Another provider's sign-in, for a provider with none of its own. */
export type OpenCodeSignInVia = { providerId: string; providerName: string; methods: OpenCodeProviderAuthMethod[] };

/**
 * The open detail view's row and the sign-in it borrows, if any (OpenCode Go
 * signs in through `opencode`). The row outlives a refresh that briefly drops
 * it, so the dialog, and any sign-in running inside it, is not unmounted.
 */
export function useOpenCodeProviderDetail(
  detailProviderId: string | null,
  catalog: readonly OpenCodeProviderDetail[],
): { provider: OpenCodeProviderDetail | null; signInVia: OpenCodeSignInVia | undefined } {
  const lastRef = useRef<OpenCodeProviderDetail | null>(null);
  const provider = useMemo(() => {
    if (!detailProviderId) return null;
    const found = catalog.find((p) => p.id === detailProviderId);
    if (found) return found;
    return lastRef.current?.id === detailProviderId ? lastRef.current : null;
  }, [detailProviderId, catalog]);
  lastRef.current = provider;
  const signInVia = useMemo((): OpenCodeSignInVia | undefined => {
    const viaId = provider ? openCodeSignInViaProvider(provider.id) : null;
    const via = viaId ? catalog.find((p) => p.id === viaId) : undefined;
    if (!via?.methods.some((m) => m.type === "oauth")) return undefined;
    return { providerId: via.id, providerName: via.name, methods: via.methods };
  }, [provider, catalog]);
  return { provider, signInVia };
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
  signInVia,
  keySource,
  verification,
  verifying,
  authMethodsError,
  onClose,
  onConnected,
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
  onConnected: () => void;
  onRetryAuthMethods?: () => void;
  onSaveKey: (key: string) => Promise<void>;
  onDeleteKey: () => Promise<void>;
  onVerifyKey: () => Promise<void>;
  /**
   * Sign in through another provider's methods, for a provider with no sign-in
   * of its own (`openCodeSignInViaProvider` in `shared/opencodeProviders.ts`).
   */
  signInVia?: OpenCodeSignInVia;
}) {
  const signInTarget = useMemo(
    () => signInVia ?? { providerId: provider.id, providerName: provider.name, methods: provider.methods },
    [provider.id, provider.methods, provider.name, signInVia],
  );
  const hasOauth = signInTarget.methods.some((method) => method.type === "oauth");
  const canSignIn = hasOauth || signInTarget.methods.some((method) => method.type === "cloud");
  // A Google sign-in an OpenCode add-on offers through the Antigravity or
  // Gemini CLI login (`isHiddenGoogleAddonOAuth`): said once, never offered.
  const hasHiddenSignIn = signInTarget.methods.some((method) => method.type === "hidden");
  // Logins live on the computer this Settings page is showing.
  const { pin, machineName, isThisMachine } = useSettingsMachineScope();
  const machineLabel = signInMachineWords(isThisMachine, machineName);
  const hostSignIn = useOpenCodeHostSignIn(signInTarget.providerId, signInTarget.methods);
  // A computer whose DAEX predates accounts cannot list them; the sheet then
  // keeps its plain sign-in, which still works there.
  const accountsState = useOpenCodeAccounts(signInTarget.providerId, pin);
  const { accounts, reload: reloadAccounts } = accountsState;
  const envVars = provider.envVars?.length ? provider.envVars : provider.envVar ? [provider.envVar] : [];
  // Prefer live OpenCode auth methods when present. Fall back to the known
  // env-key catalog only when OpenCode has not advertised methods yet (or only
  // OAuth was advertised for a dual-auth provider we also list in API_KEY_PROVIDERS).
  const supportsKey = provider.methods.some((method) => method.type === "api") || envVars.length > 0;
  const canVerify = provider.verificationSupported === true;
  const outsideKey = keySource === "env" || keySource === "config" || keySource === "host";
  // Connected OpenCode sessions (OAuth or key mirrored into OpenCode) must always
  // offer Disconnect, even when auth-method discovery failed and methods[] is
  // empty. A provider signed in through another one is disconnected there.
  const canDisconnect = keySource !== "env" && keySource !== "config" && ((!signInVia && provider.connected) || keySource === "store");
  // A provider with free models is usable before any sign-in. With a sign-in
  // on offer, "signed in" is claimed only for a real login or key. Through
  // another provider's sign-in, this provider's own models are the proof.
  const signedIn = signInVia
    ? provider.connected
    : hasOauth
      ? provider.signedIn === true || provider.hasKey
      : provider.connected;
  /** A login with no account row: an older DAEX there, or another provider's sign-in. */
  const plainLogin = accounts.length === 0 && signedIn && (provider.signedIn === true || !provider.hasKey);
  /** Signed in, and the first read of which accounts is on its way. */
  const readingAccounts = plainLogin && accountsState.loading;

  const [view, setView] = useState<"home" | "add" | "cloud">("home");
  // Only a key to give: its field is open from the start.
  const [editingKey, setEditingKey] = useState(!canSignIn && supportsKey && !provider.hasKey);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const changed = () => {
    void reloadAccounts();
    onConnected();
  };
  const signIn = useOpenCodeSignIn({ target: signInTarget, onConnected: changed });
  const cloudLogin = useOpenCodeCloudLogin({
    ...signInTarget,
    pin,
    onAdded: () => {
      setView("home");
      changed();
    },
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
            accounts.some((account) => account.cloud?.synced) ? " Its cloud logins go from all your computers." : ""}`,
          confirmLabel: "Sign out",
          destructive: true,
        }).then((ok) => {
      if (ok) void remove();
    });
  };

  const remove = async () => {
    setBusy(true);
    setError(null);
    try {
      await onDeleteKey();
      await reloadAccounts();
    } catch (err) {
      setError(plainErrorText(err, `${BRAND.NAME} couldn't remove that.`));
    } finally {
      setBusy(false);
    }
  };

  // ── The ways to sign in ──
  const ways = openCodeMethodRows({
    ...signInTarget,
    hostSignIn,
    machineLabel,
    disabled: busy,
    onPick: (index) => {
      setEditingKey(false);
      if (signInTarget.methods[index]?.type === "cloud") {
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
      replacing={provider.hasKey}
      onSave={async (key) => {
        await onSaveKey(key);
        setEditingKey(false);
      }}
      onCancel={() => setEditingKey(false)}
    />
  );
  const addKeyRow: SignInMethodRow | null = supportsKey && !provider.hasKey
    ? {
        id: "key",
        icon: <Key size={17} />,
        name: signInVia || accounts.length > 0 ? "API key instead" : "API key",
        line: signInVia
          ? "Optional: the sign-in above is enough."
          : accounts.length > 0
            ? "Used only while no account is signed in."
            : `Paste a key you made on ${providerPossessive(provider.name)} site.`,
        body: keyForm,
        open: editingKey,
        disabled: busy,
        onPick: () => setEditingKey((open) => !open),
      }
    : null;
  const usable = ways.rows.filter((row) => !row.blocked);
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

  const savedKey = supportsKey && provider.hasKey ? (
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
                <button type="button" className="ade-sis-button ade-oc-acct-use" disabled={busy || verifying} onClick={() => void onVerifyKey()}>Check</button>
              ) : null}
              {outsideKey ? null : (
                <>
                  <button type="button" className="ade-sis-button ade-oc-acct-use" disabled={busy || editingKey} onClick={() => setEditingKey(true)}>Replace</button>
                  <button
                    type="button"
                    className="kit-icon-btn ade-oc-acct-signout"
                    disabled={busy}
                    aria-label={`Delete the ${provider.name} key`}
                    title="Delete"
                    onClick={() => askToRemove("key")}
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
  const place = useOpenCodePlace();
  const models = typeof provider.modelCount === "number"
    ? `${provider.modelCount} model${provider.modelCount === 1 ? "" : "s"} in OpenCode${isThisMachine ? "" : ` on ${machineName}`}`
    : null;
  const asksToSignIn = canSignIn && !signedIn && accounts.length === 0;

  let title = asksToSignIn ? `Sign in to ${provider.name}` : signedIn || provider.hasKey || accounts.length > 0 ? provider.name : `Connect ${provider.name}`;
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
    body = <SignInMethodRows label={title} rows={lead(ways.rows, "Sign in")} more={ways.more} />;
  } else {
    actions = [
      ...(canDisconnect && !readingAccounts && (accounts.length > 0 || plainLogin)
        ? [{
            label: accounts.length > 1 ? "Sign out of all" : "Sign out",
            ariaLabel: `${accounts.length > 1 ? "Sign out of all accounts for" : "Sign out of"} ${provider.name}`,
            onClick: () => askToRemove("login"),
            disabled: busy,
            variant: "secondary" as const,
          }]
        : []),
      { label: signedIn || provider.hasKey || accounts.length > 0 ? "Done" : "Close", onClick: onClose, variant: "secondary" },
    ];
    body = (
      <div className="ade-oc-home">
        {error ? <Banner layout="inline" model={{ id: "opencode-provider-error", tone: "error", title: error }} /> : null}
        {authMethodsError && !hasOauth && !provider.hasKey && (provider.connected || !supportsKey || SIGNS_IN_WITH_ACCOUNT.has(provider.id)) ? (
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
        {accounts.length === 0 && accountsState.error && !accountsState.loading ? (
          // The plain sign-in below still works (a computer on an older
          // DAEX has no account list to give); say the list is missing.
          <Banner
            layout="inline"
            model={{
              id: `opencode-accounts-load-${signInTarget.providerId}`,
              tone: "warning",
              title: `Could not load ${signInTarget.providerName} accounts on ${machineLabel}.`,
              actions: [{ label: "Retry", onClick: () => void reloadAccounts(), variant: "secondary" }],
            }}
          />
        ) : null}
        {signInVia ? (
          <p className="ade-oc-intro">{`${provider.name} comes with your opencode.ai account. One sign-in covers both.`}</p>
        ) : provider.connected && !signedIn && accounts.length === 0 ? (
          <p className="ade-oc-intro">Free models work now. Sign in for the paid ones.</p>
        ) : null}
        <OpenCodeAccountsSection
          providerId={signInTarget.providerId}
          providerName={signInTarget.providerName}
          machineName={machineLabel}
          pin={pin}
          accounts={accounts}
          loading={accountsState.loading}
          error={accountsState.error}
          reload={reloadAccounts}
          onAddAccount={canSignIn ? () => setView("add") : null}
          onChanged={onConnected}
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
                more={ways.more}
              />
            )
            : <SignInMethodRows label={`Ways to sign in to ${provider.name}`} rows={signInRows} more={ways.more} />}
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
    </OpenCodeSheet>
  );
}
