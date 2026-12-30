/**
 * Settings, Providers, a provider inside OpenCode: its accounts.
 *
 * OpenCode keeps several logins per provider and uses one of them, the one in
 * use. A chat tied to another login waits until that one is in use again. This shows that set for the computer
 * the Settings page is on: which login is in use, a switch to another, rename
 * and sign out, and a login that rides on the computer's own gcloud, AWS or
 * Claude Code login. Every login stays on the computer it was made on.
 *
 * The login in use is the one that pays, so a change of it is asked first, and
 * it waits while a chat or a terminal runs on the provider. Those are listed
 * with a way to open each one.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowSquareOut,
  ArrowsClockwise,
  ChatCircle,
  Check,
  CloudCheck,
  Copy,
  Key,
  PencilSimple,
  Plus,
  SignOut,
  TerminalWindow,
  UserCircle,
  WarningCircle,
} from "@phosphor-icons/react";
import type {
  OpenCodeAccount,
  OpenCodeAccountActionResult,
  OpenCodeAccountBlocker,
  OpenCodeProviderAuthMethod,
} from "../../../../../shared/types/config";
import { isUnsupportedAdeActionError } from "../../../../../shared/codedError";
import { isOpenCodeHouseProvider } from "../../../../../shared/opencodeProviders";
import type { OpenProjectBinding } from "../../../../../shared/types";
import { confirmDialog, promptDialog } from "../../../ui/dialog";
import { Banner } from "../../../ui/notice/Banner";
import { openChatOnOtherMachine } from "../../../chat/CrossMachineHandoffBanner";
import { remoteTargetMachineKeyNow } from "../../../../state/projectMachines";
import { useSettingsMachineScope } from "../../SettingsMachineScope";
import { useCopyToClipboard } from "../../../../hooks/useCopyToClipboard";
import { copyTextToClipboard } from "../../../../lib/launchPromptClipboard";
import { OpenCodePromptFields, SheetForm, promptDefaults, promptsMissing, visiblePrompts } from "./OpenCodePromptFields";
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

export type OpenCodeAccountsState = {
  accounts: OpenCodeAccount[];
  /** Chats and terminals that run on the provider now. The login in use can't change until they stop. */
  blockers: OpenCodeAccountBlocker[];
  /** An old opencode.ai sign-in is still saved. It no longer works. */
  legacyConsoleSignIn: boolean;
  /** The computer's version can't list or change accounts. */
  unsupported: boolean;
  /** The computer answered at least once, so an empty list means none. */
  ready: boolean;
  loading: boolean;
  error: string | null;
  reload: () => Promise<void>;
};

const NO_ACCOUNTS: Pick<OpenCodeAccountsState, "accounts" | "blockers" | "legacyConsoleSignIn"> = {
  accounts: [], blockers: [], legacyConsoleSignIn: false,
};

/** Zen and Go take a Console key from the API keys page. What OpenCode itself still holds for them pays for nothing here. */
const modelProviderAccounts = (accounts: readonly OpenCodeAccount[]) => accounts.filter((account) => !isOpenCodeHouseProvider(account.providerId));

/** OpenCode logins on the page's machine: one provider's, or all of them (null). Reloads when the machine changes. */
export function useOpenCodeAccounts(providerId: string | null, pin: OpenProjectBinding | null): OpenCodeAccountsState {
  const [read, setRead] = useState(NO_ACCOUNTS);
  const [ready, setReady] = useState(false);
  const [unsupported, setUnsupported] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const pinRef = useRef(pin);
  pinRef.current = pin;
  const requestRef = useRef(0);

  const reload = useCallback(async () => {
    const request = ++requestRef.current;
    setLoading(true);
    try {
      const result = await window.ade.ai.opencodeAccounts(providerId ? { providerId } : {}, pinRef.current);
      if (request !== requestRef.current) return;
      setRead({
        accounts: modelProviderAccounts(result.accounts),
        blockers: result.blockers ?? [],
        legacyConsoleSignIn: (result.legacyHouseOAuthProviderIds?.length ?? 0) > 0,
      });
      setReady(true);
      setUnsupported(false);
      setError(null);
    } catch (err) {
      if (request !== requestRef.current) return;
      // A lost connection does not mean that the computer was updated.
      if (isUnsupportedAdeActionError(err)) setUnsupported(true);
      setError(plainErrorText(err, `${BRAND.NAME} couldn't read the OpenCode accounts.`));
    } finally {
      if (request === requestRef.current) setLoading(false);
    }
  }, [providerId]);

  // Keyed on the pin's key, not the object: a rebuilt pin for the same machine
  // must not refetch. Another machine starts from nothing.
  const pinKey = pin?.key ?? null;
  const shownKey = useRef(pinKey);
  useEffect(() => {
    if (shownKey.current !== pinKey) {
      shownKey.current = pinKey;
      setRead(NO_ACCOUNTS);
      setReady(false);
      setUnsupported(false);
      setError(null);
    }
    void reload();
  }, [reload, pinKey]);

  // The person opens a listed chat, stops it and comes back.
  const blocked = read.blockers.length > 0;
  useEffect(() => {
    if (!blocked) return;
    const again = () => void reload();
    window.addEventListener("focus", again);
    return () => window.removeEventListener("focus", again);
  }, [blocked, reload]);

  return { ...read, ready, unsupported, loading, error, reload };
}

/** What a computer's OpenCode is signed in to, in a few words. */
export function openCodeAccountsSummary(state: Pick<OpenCodeAccountsState, "accounts" | "ready" | "unsupported" | "error">): string {
  const count = state.accounts.length;
  if (count > 0) return `${count} ${count === 1 ? "account" : "accounts"}`;
  if (state.unsupported) return `Update ${BRAND.NAME} there`;
  if (state.error) return "Accounts unavailable";
  return state.ready ? "No accounts" : "Checking…";
}

/** The same words for each of the person's computers that is online, by computer id. */
export function useOpenCodeComputerSummaries(computers: readonly { id: string; pin: OpenProjectBinding | null }[]): ReadonlyMap<string, string> {
  const [texts, setTexts] = useState<ReadonlyMap<string, string>>(new Map());
  const latest = useRef(computers);
  latest.current = computers;
  const key = computers.map((computer) => `${computer.id}=${computer.pin?.key ?? ""}`).join("|");
  useEffect(() => {
    let current = true;
    for (const { id, pin } of latest.current) {
      const show = (state: Parameters<typeof openCodeAccountsSummary>[0]) => {
        if (current) setTexts((last) => new Map(last).set(id, openCodeAccountsSummary(state)));
      };
      window.ade.ai.opencodeAccounts({}, pin).then(
        ({ accounts }) => show({ accounts: modelProviderAccounts(accounts), ready: true, unsupported: false, error: null }),
        (error: unknown) => show({ accounts: [], ready: true, unsupported: isUnsupportedAdeActionError(error), error: "unread" }),
      );
    }
    return () => { current = false; };
  }, [key]);
  return texts;
}

/** Why the login in use can't change now, in a few words. Null when it can. */
export function openCodeBlockedReason(blockers: readonly OpenCodeAccountBlocker[]): string | null {
  return blockers.length > 0 ? "Stop the running sessions above first." : null;
}

/** The chats and terminals that hold the login in use, each with a way to open it. */
export function OpenCodeBlockers({ blockers, providerName, machineName, checking, onCheckAgain }: {
  blockers: readonly OpenCodeAccountBlocker[];
  providerName: string;
  /** The computer inside a sentence. */
  machineName: string;
  checking: boolean;
  onCheckAgain: () => void;
}) {
  const { isThisMachine, machineId } = useSettingsMachineScope();
  if (blockers.length === 0) return null;
  const open = (blocker: OpenCodeAccountBlocker) => openChatOnOtherMachine(blocker.sessionId, {
    targetMachineKey: isThisMachine ? null : remoteTargetMachineKeyNow(machineId),
    targetProjectId: blocker.projectId,
  });
  return (
    <section className="ade-oc-acct" aria-label={`Sessions that use ${providerName}`}>
      <Banner
        layout="inline"
        model={{
          id: `opencode-blockers-${providerName}`,
          tone: "warning",
          title: blockers.length === 1
            ? `A session uses ${providerName} on ${machineName}.`
            : `${blockers.length} sessions use ${providerName} on ${machineName}.`,
          detail: `Stop ${blockers.length === 1 ? "it" : "them"} before you change the account that pays.`,
          actions: [{ label: checking ? "Checking…" : "Check again", onClick: onCheckAgain, disabled: checking, variant: "secondary" }],
        }}
      />
      <ul className="ade-ways-list">
        {blockers.map((blocker) => (
          <li key={`${blocker.kind}/${blocker.sessionId}`} className="ade-ways-row ade-oc-acct-row">
            <span className="ade-ways-well" data-tone="plain" aria-hidden>
              {blocker.kind === "cli" ? <TerminalWindow size={17} /> : <ChatCircle size={17} />}
            </span>
            <div className="ade-ways-text">
              <div className="ade-ways-name"><span className="ade-oc-acct-name" title={blocker.label} data-ph-mask="">{blocker.label}</span></div>
              <div className="ade-ways-line">{blocker.kind === "cli" ? "Terminal" : "Chat"}</div>
            </div>
            <div className="ade-oc-acct-actions">
              <button type="button" className="ade-sis-button ade-oc-acct-use" aria-label={`Open ${blocker.label}`} onClick={() => open(blocker)}>
                <ArrowSquareOut size={12} aria-hidden /> Open
              </button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** An error shows above a list that can be scrolled out of its sight. */
export function scrollToError(element: HTMLElement | null): void {
  element?.scrollIntoView?.({ block: "nearest" });
}

function ReadinessLine({ account, machineName }: { account: OpenCodeAccount; machineName: string }) {
  const { copy, copied } = useCopyToClipboard({ write: copyTextToClipboard });
  const readiness = account.cloud?.readiness;
  if (!readiness || readiness.state === "unknown") return null;
  if (readiness.state === "ready") {
    return (
      <div className="ade-ways-line ade-oc-acct-readiness" title={readiness.detail}>
        <span><span className="kit-dot" data-state="ok" aria-hidden />Ready</span>
      </div>
    );
  }
  return (
    <div className="ade-ways-line ade-oc-acct-readiness" data-state="warn">
      <span><span className="kit-dot" data-state="warn" aria-hidden />{readiness.detail.replace(/this computer/iu, (words) => (words.startsWith("T") ? machineName.replace(/^./u, (first) => first.toUpperCase()) : machineName))} Run</span>
      <code>{readiness.command}</code>
      <button
        type="button"
        className="kit-icon-btn ade-oc-acct-copy"
        aria-label={`Copy ${readiness.command}`}
        title="Copy"
        onClick={() => void copy(readiness.command)}
      >
        {copied ? <Check size={12} weight="bold" aria-hidden /> : <Copy size={12} aria-hidden />}
      </button>
      <span className="sr-only" role="status">{copied ? "Command copied" : ""}</span>
    </div>
  );
}

function AccountRow({
  account,
  providerName,
  machineName,
  busy,
  useBlocked,
  signOutBlocked,
  onActivate,
  onRename,
  onRemove,
}: {
  account: OpenCodeAccount;
  providerName: string;
  machineName: string;
  busy: boolean;
  /** Why this account can't be chosen now. The button stays, dimmed. */
  useBlocked: string | null;
  signOutBlocked: string | null;
  onActivate: (account: OpenCodeAccount) => void;
  onRename: (account: OpenCodeAccount) => void;
  onRemove: (account: OpenCodeAccount) => void;
}) {
  const name = openCodeAccountName(account, providerName);
  return (
    <li className="ade-ways-row ade-oc-acct-row" data-active={account.active || undefined} tabIndex={account.active ? -1 : undefined}>
      <span className="ade-ways-well" data-tone={account.active ? "ok" : "plain"} aria-hidden>
        {account.cloud ? <CloudCheck size={17} /> : account.kind === "api_key" ? <Key size={17} /> : <UserCircle size={18} />}
      </span>
      <div className="ade-ways-text">
        <div className="ade-ways-name">
          <span className="ade-oc-acct-name" data-full="true" data-streamer-private="">{name}</span>
          {account.active ? <span className="ade-ways-tag">In use</span> : null}
        </div>
        <div className="ade-ways-line">{openCodeAccountDetail(account)}</div>
        <ReadinessLine account={account} machineName={machineName} />
      </div>
      <div className="ade-oc-acct-actions">
        {account.active ? null : (
          <button
            type="button"
            className="ade-sis-button ade-oc-acct-use"
            disabled={busy}
            aria-disabled={useBlocked ? true : undefined}
            aria-label={useBlocked ? `Use ${name}. ${useBlocked}` : `Use ${name}`}
            title={useBlocked ?? undefined}
            onClick={useBlocked ? undefined : () => onActivate(account)}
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
          aria-disabled={signOutBlocked ? true : undefined}
          aria-label={signOutBlocked ? `Sign out ${name}. ${signOutBlocked}` : `Sign out ${name}`}
          title={signOutBlocked ?? "Sign out"}
          onClick={signOutBlocked ? undefined : () => onRemove(account)}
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
  state,
  lastSignOutBlocked,
  onAddAccount,
  onChanged,
}: {
  providerId: string;
  providerName: string;
  /** The machine as it reads mid-sentence: "this computer", or its name. */
  machineName: string;
  pin: OpenProjectBinding | null;
  state: OpenCodeAccountsState;
  /** Why the only account can't be signed out: a key would start to pay. Null when none would. */
  lastSignOutBlocked: string | null;
  /** Null when this computer has no way to add one more. */
  onAddAccount: (() => void) | null;
  /** After a switch, rename or sign-out, so the page re-reads provider status. */
  onChanged: () => void;
}) {
  const { accounts, blockers, loading, error, reload } = state;
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  /** Read out, not drawn: "In use" moves to the new account, and a toast would cover the sheet's buttons. */
  const [spoken, setSpoken] = useState("");
  const held = openCodeBlockedReason(blockers);
  /** The one in use is first, so a long list never hides who pays. */
  const listed = useMemo(() => [...accounts].sort((a, b) => Number(b.active) - Number(a.active)), [accounts]);
  const activeId = listed[0]?.active ? listed[0].id : null;
  const listRef = useRef<HTMLUListElement | null>(null);
  const shownActiveId = useRef(activeId);
  useEffect(() => {
    if (shownActiveId.current === activeId) return;
    shownActiveId.current = activeId;
    const row = activeId ? listRef.current?.querySelector<HTMLElement>("[data-active]") : null;
    if (!row) return;
    // The row moved to the top, and its "Use" button, which had the focus, is gone.
    row.scrollIntoView?.({ block: "nearest" });
    if (document.activeElement === document.body) row.focus({ preventScroll: true });
  }, [activeId]);

  const run = useCallback(
    async (account: OpenCodeAccount, work: () => Promise<OpenCodeAccountActionResult>, done?: string) => {
      setBusyId(account.id);
      setActionError(null);
      setSpoken("");
      try {
        const result = await work();
        if (!result.ok) {
          // A session that started since the last read: the list above names it.
          if (result.blockers?.length) await reload();
          else setActionError(result.error ?? "That account change did not go through.");
          return;
        }
        await reload();
        if (done) setSpoken(done);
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
      const current = accounts.find((entry) => entry.active && entry.id !== account.id);
      const currentName = current ? openCodeAccountName(current, providerName) : null;
      // Two logins that nobody named read the same.
      const old = currentName === name ? "the current account" : currentName;
      void confirmDialog({
        title: `Use ${name} for ${providerName}?`,
        message: `OpenCode on ${machineName} will use ${name} for ${providerName}${old ? ` instead of ${old}` : ""}.${
          // A chat is tied to a sign-in, never to a key.
          old && current?.kind !== "api_key" ? ` Chats tied to ${old} need that account in use to resume.` : ""}`,
        confirmLabel: "Use this account",
      }).then((ok) => {
        if (!ok) return;
        void run(
          account,
          () => window.ade.ai.opencodeAccountActivate({ id: account.id }, pin),
          `${providerName} now uses ${name}`,
        );
      });
    },
    [accounts, machineName, pin, providerName, run],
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
      void confirmDialog({
        title: `Sign out ${name}?`,
        message: account.active
          ? `${providerName} on ${machineName} stops using it.`
          : `It is removed from ${machineName}. The account in use stays the same.`,
        confirmLabel: "Sign out",
        destructive: true,
      }).then((ok) => {
        if (ok) void run(account, () => window.ade.ai.opencodeAccountRemove({ id: account.id }, pin));
      });
    },
    [machineName, pin, providerName, run],
  );

  if (accounts.length === 0) return null;
  /** Nothing else may start to pay because a person signed out. */
  const signOutBlocked = (account: OpenCodeAccount): string | null => {
    if (!account.active) return null;
    if (held) return held;
    if (accounts.length > 1) return "Use another account first.";
    return lastSignOutBlocked;
  };
  // A failed refresh keeps the last list; only say so when it is stale.
  const shownError = actionError ?? error;

  return (
    <section className="ade-oc-acct" aria-label={`${providerName} accounts`}>
      <header className="ade-oc-acct-head">
        <h3 className="ade-oc-label">Accounts</h3>
        <span className="ade-oc-acct-count">{accounts.length}</span>
        {loading ? <ArrowsClockwise size={12} className="animate-spin motion-reduce:animate-none ade-oc-acct-spin" aria-label="Refreshing" /> : null}
        {onAddAccount ? (
          <button
            type="button"
            className="ade-sis-button ade-oc-add"
            aria-disabled={held ? true : undefined}
            aria-label={held ? `Add account. ${held}` : undefined}
            title={held ?? undefined}
            onClick={held ? undefined : onAddAccount}
          >
            <Plus size={12} weight="bold" aria-hidden /> Add account
          </button>
        ) : null}
      </header>
      {shownError ? (
        <div ref={scrollToError}>
          <Banner
            layout="inline"
            model={{
              id: `opencode-accounts-${providerId}`,
              tone: "error",
              title: shownError,
              actions: [{ label: "Retry", onClick: () => { setActionError(null); void reload(); }, variant: "secondary" }],
            }}
          />
        </div>
      ) : null}
      <ul className="ade-ways-list" ref={listRef}>
        {listed.map((account) => (
          <AccountRow
            key={account.id}
            account={account}
            providerName={providerName}
            machineName={machineName}
            busy={busyId !== null}
            useBlocked={held}
            signOutBlocked={signOutBlocked(account)}
            onActivate={activate}
            onRename={rename}
            onRemove={remove}
          />
        ))}
      </ul>
      <span className="sr-only" role="status">{spoken}</span>
      {accounts.length > 1 ? (
        <span className="ade-sif-hint">{`The account in use pays for ${providerName} models in new OpenCode chats. To sign out of it, use another account first.`}</span>
      ) : null}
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
  onBlocked,
}: {
  providerId: string;
  providerName: string;
  /** The provider's full method list; indexes are OpenCode's. */
  methods: readonly OpenCodeProviderAuthMethod[];
  pin: OpenProjectBinding | null;
  onAdded: () => void;
  /** A session uses the provider now, so nothing was added. */
  onBlocked: () => void;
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
        if (result.blockers?.length) onBlocked();
        else setError(result.error ?? `OpenCode could not add the ${providerName} login.`);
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
    <SheetForm submitLabel="Add login" canSubmit={login.canSubmit} onSubmit={login.submit}>
      <p className="ade-oc-intro">
        {`OpenCode uses the ${kind} already on ${machineName}, and ${BRAND.NAME} stores no key. It stays on ${machineName}.`}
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
    </SheetForm>
  );
}
