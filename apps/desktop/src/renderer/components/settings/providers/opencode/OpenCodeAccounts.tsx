/**
 * Settings, Providers, a provider inside OpenCode: its accounts.
 *
 * OpenCode keeps several logins per provider and uses one of them, the one in
 * use, for every chat on the computer. This shows that set for the computer
 * the Settings page is on: which login is in use, a one-click switch to
 * another, rename and sign out, and a cloud login that rides on the computer's
 * own gcloud or AWS login.
 *
 * A cloud login is saved to the account, so each of the person's computers
 * sets it up; whether one has the gcloud or AWS login behind it is its own
 * answer, shown on the row with the command that fixes it.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowsClockwise,
  CloudCheck,
  Copy,
  Key,
  PencilSimple,
  Plus,
  SignOut,
  UserCircle,
  WarningCircle,
} from "@phosphor-icons/react";
import type { OpenCodeAccount, OpenCodeProviderAuthMethod } from "../../../../../shared/types/config";
import type { OpenProjectBinding } from "../../../../../shared/types";
import { confirmDialog, promptDialog } from "../../../ui/dialog";
import { Banner } from "../../../ui/notice/Banner";
import { showToast } from "../../../app/toast/toastStore";
import { copyTextToClipboard } from "../../../../lib/launchPromptClipboard";
import { isImeComposing } from "../../../../lib/imeComposition";
import { OpenCodePromptFields, promptDefaults, promptsMissing, visiblePrompts } from "./OpenCodePromptFields";
import { cloudMethodName } from "./openCodeMethods";
import "../signInSheet.css";
import "../signInMethods.css";
import "./openCodeAccounts.css";
import { plainErrorText } from "../../../../lib/plainError";
import { BRAND } from "../../../../../shared/brand";

/** Labels OpenCode gives a login when nobody named it; they say nothing about which login it is. */
const GENERIC_LABELS = new Set(["oauth", "api key", "manually enter api key", "credential"]);

/** What a login is, in words: "Subscription", "API key", "Google Cloud login, my-project, global". */
export function openCodeAccountDetail(account: OpenCodeAccount): string {
  if (account.cloud) {
    return [cloudMethodName(account.cloud.methodId), ...Object.values(account.cloud.details)].join(", ");
  }
  if (account.kind === "subscription") return "Subscription";
  if (account.kind === "api_key") return "API key";
  return "Login";
}

/** The account's name: the user's label, else what it is. */
export function openCodeAccountName(account: OpenCodeAccount, providerName: string): string {
  const label = account.label.trim();
  const generic = !label
    || GENERIC_LABELS.has(label.toLowerCase())
    || label.toLowerCase() === account.providerId.toLowerCase()
    || label.toLowerCase() === providerName.toLowerCase();
  if (!generic) return label;
  if (account.cloud) return Object.values(account.cloud.details)[0] ?? cloudMethodName(account.cloud.methodId);
  return account.kind === "subscription" ? `${providerName} subscription` : `${providerName} key`;
}

/** What signing a login out does, said before it happens. */
function signOutMessage(args: {
  synced: boolean;
  inUse: boolean;
  accountCount: number;
  providerName: string;
  machineName: string;
}): string {
  if (args.synced) return `It is removed from ${args.providerName} on all your computers.`;
  if (args.inUse && args.accountCount > 1) {
    return `${args.providerName} switches to your next account on ${args.machineName}.`;
  }
  return `${args.providerName} on ${args.machineName} stops using it.`;
}

/** One provider's OpenCode logins on the page's machine. Reloads when the machine changes. */
export function useOpenCodeAccounts(providerId: string, pin: OpenProjectBinding | null) {
  const [accounts, setAccounts] = useState<OpenCodeAccount[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const pinRef = useRef(pin);
  pinRef.current = pin;
  const requestRef = useRef(0);

  const reload = useCallback(async () => {
    const request = ++requestRef.current;
    setLoading(true);
    try {
      const result = await window.ade.ai.opencodeAccounts({ providerId }, pinRef.current);
      if (request !== requestRef.current) return;
      setAccounts(result.accounts);
      setError(null);
    } catch (err) {
      if (request !== requestRef.current) return;
      setError(plainErrorText(err, `${BRAND.NAME} couldn't read the OpenCode accounts.`));
    } finally {
      if (request === requestRef.current) setLoading(false);
    }
  }, [providerId]);

  // Keyed on the pin's key, not the object: a rebuilt pin for the same machine
  // must not refetch.
  const pinKey = pin?.key ?? null;
  useEffect(() => {
    void reload();
  }, [reload, pinKey]);

  return { accounts, loading, error, reload };
}

function ReadinessLine({ account, machineName }: { account: OpenCodeAccount; machineName: string }) {
  const readiness = account.cloud?.readiness;
  if (!readiness || readiness.state === "unknown") return null;
  if (readiness.state === "ready") {
    return (
      <div className="ade-ways-line ade-oc-acct-readiness" title={readiness.detail}>
        <span className="kit-dot" data-state="ok" aria-hidden />
        <span>Ready on {machineName}</span>
      </div>
    );
  }
  return (
    <div className="ade-ways-line ade-oc-acct-readiness" data-state="warn">
      <span className="kit-dot" data-state="warn" aria-hidden />
      <span>{readiness.detail.replace(/this computer/iu, (words) => (words.startsWith("T") ? machineName.replace(/^./u, (first) => first.toUpperCase()) : machineName))} Run</span>
      <code>{readiness.command}</code>
      <button
        type="button"
        className="kit-icon-btn ade-oc-acct-copy"
        aria-label={`Copy ${readiness.command}`}
        title="Copy"
        onClick={() => {
          void copyTextToClipboard(readiness.command).then((ok) => {
            if (ok) showToast({ title: "Command copied", tone: "success" });
          });
        }}
      >
        <Copy size={12} />
      </button>
    </div>
  );
}

function AccountRow({
  account,
  providerName,
  machineName,
  busy,
  onActivate,
  onRename,
  onRemove,
}: {
  account: OpenCodeAccount;
  providerName: string;
  machineName: string;
  busy: boolean;
  onActivate: (account: OpenCodeAccount) => void;
  onRename: (account: OpenCodeAccount) => void;
  onRemove: (account: OpenCodeAccount) => void;
}) {
  const name = openCodeAccountName(account, providerName);
  return (
    <li className="ade-ways-row ade-oc-acct-row">
      <span className="ade-ways-well" data-tone={account.active ? "ok" : "plain"} aria-hidden>
        {account.cloud ? <CloudCheck size={17} /> : account.kind === "api_key" ? <Key size={17} /> : <UserCircle size={18} />}
      </span>
      <div className="ade-ways-text">
        <div className="ade-ways-name">
          <span className="ade-oc-acct-name" title={name} data-streamer-private="">{name}</span>
          {account.active ? <span className="ade-ways-tag">In use</span> : null}
        </div>
        <div className="ade-ways-line">
          {openCodeAccountDetail(account)}
          {account.cloud?.synced ? ". On all your computers." : null}
        </div>
        <ReadinessLine account={account} machineName={machineName} />
      </div>
      <div className="ade-oc-acct-actions">
        {account.active ? null : (
          <button
            type="button"
            className="ade-sis-button ade-oc-acct-use"
            disabled={busy}
            aria-label={`Use ${name}`}
            onClick={() => onActivate(account)}
          >
            Use
          </button>
        )}
        <button
          type="button"
          className="kit-icon-btn"
          disabled={busy}
          aria-label={`Rename ${name}`}
          title="Rename"
          onClick={() => onRename(account)}
        >
          <PencilSimple size={14} />
        </button>
        <button
          type="button"
          className="kit-icon-btn ade-oc-acct-signout"
          disabled={busy}
          aria-label={`Sign out ${name}`}
          title="Sign out"
          onClick={() => onRemove(account)}
        >
          <SignOut size={14} />
        </button>
      </div>
    </li>
  );
}

/**
 * The accounts list and its "Add account". Renders nothing
 * until the computer has a login for the provider: the sheet's ways to sign in
 * cover that case.
 */
export function OpenCodeAccountsSection({
  providerId,
  providerName,
  machineName,
  pin,
  accounts,
  loading,
  error,
  reload,
  onAddAccount,
  onChanged,
}: {
  providerId: string;
  providerName: string;
  /** The machine as it reads mid-sentence: "this computer", or its name. */
  machineName: string;
  pin: OpenProjectBinding | null;
  accounts: OpenCodeAccount[];
  loading: boolean;
  error: string | null;
  reload: () => Promise<void>;
  /** Null when this computer has no way to add one more. */
  onAddAccount: (() => void) | null;
  /** After a switch, rename or sign-out, so the page re-reads provider status. */
  onChanged: () => void;
}) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const run = useCallback(
    async (account: OpenCodeAccount, work: () => Promise<{ ok: boolean; error?: string }>, done?: string) => {
      setBusyId(account.id);
      setActionError(null);
      try {
        const result = await work();
        if (!result.ok) {
          setActionError(result.error ?? "That account change did not go through.");
          return;
        }
        if (done) showToast({ title: done, tone: "success" });
        await reload();
        onChanged();
      } catch (err) {
        setActionError(plainErrorText(err, "That account change didn't go through."));
      } finally {
        setBusyId(null);
      }
    },
    [onChanged, reload],
  );

  const activate = useCallback(
    (account: OpenCodeAccount) => {
      const name = openCodeAccountName(account, providerName);
      void run(
        account,
        () => window.ade.ai.opencodeAccountActivate({ id: account.id }, pin),
        `${providerName} now uses ${name}`,
      );
    },
    [pin, providerName, run],
  );

  const rename = useCallback(
    (account: OpenCodeAccount) => {
      void promptDialog({
        title: "Rename account",
        defaultValue: openCodeAccountName(account, providerName),
        confirmLabel: "Rename",
        validate: (value) => (value.trim().length > 80 ? "Keep it under 80 characters." : null),
      }).then((label) => {
        const next = label?.trim();
        if (!next) return;
        void run(account, () => window.ade.ai.opencodeAccountRename({ id: account.id, label: next }, pin));
      });
    },
    [pin, providerName, run],
  );

  const remove = useCallback(
    (account: OpenCodeAccount) => {
      const name = openCodeAccountName(account, providerName);
      const synced = account.cloud?.synced === true;
      void confirmDialog({
        title: `Sign out ${name}?`,
        message: signOutMessage({ synced, inUse: account.active, accountCount: accounts.length, providerName, machineName }),
        confirmLabel: "Sign out",
        destructive: true,
      }).then((ok) => {
        if (ok) void run(account, () => window.ade.ai.opencodeAccountRemove({ id: account.id }, pin));
      });
    },
    [accounts.length, machineName, pin, providerName, run],
  );

  if (accounts.length === 0) return null;
  // A failed refresh keeps the last list; only say so when it is stale.
  const shownError = actionError ?? error;

  return (
    <section className="ade-oc-acct" aria-label={`${providerName} accounts`}>
      <header className="ade-oc-acct-head">
        <h3 className="ade-oc-label">Accounts</h3>
        <span className="ade-oc-acct-count">{accounts.length}</span>
        {loading ? <ArrowsClockwise size={12} className="animate-spin motion-reduce:animate-none ade-oc-acct-spin" aria-label="Refreshing" /> : null}
        {onAddAccount ? (
          <button type="button" className="ade-sis-button ade-oc-add" onClick={onAddAccount}>
            <Plus size={12} weight="bold" aria-hidden /> Add account
          </button>
        ) : null}
      </header>
      {shownError ? (
        <Banner
          layout="inline"
          model={{
            id: `opencode-accounts-${providerId}`,
            tone: "error",
            title: shownError,
            actions: [{ label: "Retry", onClick: () => { setActionError(null); void reload(); }, variant: "secondary" }],
          }}
        />
      ) : null}
      <ul className="ade-ways-list">
        {accounts.map((account) => (
          <AccountRow
            key={account.id}
            account={account}
            providerName={providerName}
            machineName={machineName}
            busy={busyId !== null}
            onActivate={activate}
            onRename={rename}
            onRemove={remove}
          />
        ))}
      </ul>
      {accounts.length > 1 ? <span className="ade-sif-hint">Every chat on {machineName} uses the one marked In use.</span> : null}
    </section>
  );
}

/** A cloud login being set up: OpenCode's questions, a name, and the save. */
export function useOpenCodeCloudLogin({
  providerId,
  providerName,
  methods,
  pin,
  onAdded,
}: {
  providerId: string;
  providerName: string;
  /** The provider's full method list; indexes are OpenCode's. */
  methods: readonly OpenCodeProviderAuthMethod[];
  pin: OpenProjectBinding | null;
  onAdded: () => void;
}) {
  const [index, setIndex] = useState<number | null>(null);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const method = index === null ? null : methods[index] ?? null;
  const prompts = method?.prompts ?? [];
  const canSubmit = method !== null && !busy && !promptsMissing(prompts, answers);

  const open = (next: number) => {
    setIndex(next);
    setAnswers(promptDefaults(methods[next]?.prompts ?? []));
    setName("");
    setError(null);
  };

  const submit = async () => {
    if (!canSubmit || index === null) return;
    setBusy(true);
    setError(null);
    try {
      const result = await window.ade.ai.opencodeCloudConnect({
        providerId,
        methodIndex: index,
        inputs: Object.fromEntries(visiblePrompts(prompts, answers).map((prompt) => [prompt.key, answers[prompt.key]?.trim() ?? ""])),
        ...(name.trim() ? { label: name.trim() } : {}),
      }, pin);
      if (!result.ok) {
        setError(result.error ?? `OpenCode could not add the ${providerName} login.`);
        return;
      }
      onAdded();
    } catch (err) {
      setError(plainErrorText(err, `${BRAND.NAME} couldn't add that login.`));
    } finally {
      setBusy(false);
    }
  };

  return {
    method,
    prompts,
    answers,
    answer: (key: string, value: string) => setAnswers((prev) => ({ ...prev, [key]: value })),
    name,
    setName,
    busy,
    error,
    canSubmit,
    open,
    submit: () => void submit(),
  };
}

export function OpenCodeCloudLoginForm({ login, machineName }: {
  login: ReturnType<typeof useOpenCodeCloudLogin>;
  /** The computer inside a sentence. */
  machineName: string;
}) {
  const kind = cloudMethodName(login.method?.methodId);
  return (
    <form
      className="ade-sif"
      onSubmit={(event) => {
        event.preventDefault();
        login.submit();
      }}
      onKeyDown={(event) => {
        // Enter that ends an IME word is not a submit.
        if (event.key === "Enter" && isImeComposing(event)) event.preventDefault();
      }}
    >
      <p className="ade-oc-intro">
        {`OpenCode uses the ${kind} already on ${machineName}, and ${BRAND.NAME} stores no key. These answers are saved to your account, for all your computers.`}
      </p>
      <OpenCodePromptFields prompts={login.prompts} answers={login.answers} disabled={login.busy} onAnswer={login.answer} />
      <label className="ade-sif-field">
        <span className="ade-sif-label">Name<span className="ade-sif-optional">optional</span></span>
        <input
          className="ade-sif-input"
          value={login.name}
          maxLength={80}
          disabled={login.busy}
          autoComplete="off"
          placeholder={(login.prompts[0] && login.answers[login.prompts[0].key]) || kind}
          onChange={(event) => login.setName(event.target.value)}
        />
      </label>
      {login.error ? (
        <div className="ade-sif-error" role="alert"><WarningCircle size={14} weight="fill" aria-hidden />{login.error}</div>
      ) : null}
      <button type="submit" className="ade-sis-sr-only" tabIndex={-1} aria-hidden disabled={!login.canSubmit}>Add login</button>
    </form>
  );
}
