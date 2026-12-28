/**
 * The Claude Code and Codex account sheet: an account's own login in a
 * private PTY on its machine (`providerInstances.login*`), drawn in the
 * shared sign-in frame. `useAccountSignInSheet` hosts it on the Settings
 * page's machine.
 */
import React, { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { isWebClientMode } from "../../../lib/webClientMode";
import { isUnsupportedAdeActionError } from "../../../../shared/codedError";
import { isProviderLoginLive, type OpenProjectBinding } from "../../../../shared/types";
import { providerInstanceHasAccount, type ProviderInstance, type ProviderInstanceProvider, type ProviderLoginStatus } from "../../../../shared/types/providerInstances";
import { ProviderTerminalSignInSheet } from "./ClaudeTerminalSignInSheet";
import { accountIdentityLine } from "./accounts/accountPresentation";
import { pinnedProviderInstances } from "./accounts/useProviderInstances";
import { providerActionMessage } from "./providerErrorMessage";
import { linkHost, signInAccountMismatch, type SignInStage } from "./signInSheetParts";
import { isCheckingCode, SignInSheetFrame, STATUS_POLL_MS, useSuccessHold, verifyingHintFor, type SignInMachine, type SignInSheetView } from "./signInSheetFrame";
import { retryTransientSignInCall, useSignInPoll } from "./signInTransport";
import { SignInQueueContext, useSignInQueue } from "./signInQueue";
import { useSettingsMachineScope } from "../SettingsMachineScope";
import { UseItOn, whereWithout } from "./computers/AccountComputersMenu";
import type { SignInComputer } from "./computers/computerSignInsModel";
import { BRAND } from "../../../../shared/brand";

type AccountPhase = "form" | "signing" | "success" | "failed";

function accountStartFailure(err: unknown): string {
  // A pinned machine on an ADE from before in-app sign-in has no login actions.
  if (isUnsupportedAdeActionError(err)) {
    return `That machine runs an older ${BRAND.NAME} that cannot sign in from Settings. Update ${BRAND.NAME} there, then sign in to this account again.`;
  }
  return providerActionMessage(err, "That sign-in could not be started.");
}

type AccountSignInSheetProps = SignInMachine & {
  provider: ProviderInstanceProvider;
  providerLabel: string;
  /** Present when reopening sign-in for an account that already exists. */
  existingInstance?: ProviderInstance | null;
  /** The login a new account is meant for, e.g. one being added back. */
  expectedEmail?: string;
  /** The computers a new account can be used on; null: not asked. */
  useOn?: readonly SignInComputer[] | null;
  /** Called on every close. `changed` is true once anything was written; `signedIn` only after a sign-in that worked. */
  onClose: (changed: boolean, signedIn?: boolean) => void;
};

/**
 * Add a login for one provider, or sign an existing one in again. The host
 * runs the provider's own login for THIS account's config home in a private
 * PTY (`provider_instances.loginStart`) and reports the link, a device code,
 * and whether it waits for a pasted code. The outcome is read, not assumed:
 * the host verifies the account's saved login when the CLI exits, and the
 * sheet polls that status.
 */
function AccountSignInSheet({
  provider,
  providerLabel,
  existingInstance,
  expectedEmail,
  useOn = null,
  onClose,
  pin,
  isThisMachine,
  machineName,
}: AccountSignInSheetProps) {
  // A never-used Claude config home can be reused by Add account, but the
  // person still gets the local choice between a browser login and an API key.
  const resuming = Boolean(existingInstance && (provider !== "claude" || providerInstanceHasAccount(existingInstance)));
  const [terminalId, setTerminalId] = useState<string | null>(null);
  /** One of several computers: the person already said where, so nothing is asked first. */
  const queue = useContext(SignInQueueContext);
  const queued = queue != null;
  const { isCloudComputer } = useSettingsMachineScope();
  const terminal = (provider === "claude" || provider === "codex") && (isCloudComputer || !isThisMachine || isWebClientMode());
  const [phase, setPhase] = useState<AccountPhase>(resuming || queued || terminal ? "signing" : "form");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [login, setLogin] = useState<ProviderLoginStatus | null>(null);
  const [code, setCode] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const [signedInAs, setSignedInAs] = useState<string | null>(null);
  const [notOn, setNotOn] = useState<ReadonlySet<string>>(new Set());

  const instanceIdRef = useRef<string | null>(existingInstance?.id ?? null);
  const loginRef = useRef<ProviderLoginStatus | null>(null);
  /** Orders overlapping starts: only the newest one may apply its reply. */
  const startSeqRef = useRef(0);
  const changedRef = useRef(false);
  const apiKeySaved = () => {
    changedRef.current = true;
    // Continue on the next computer without claiming a subscription sign-in.
    queue?.skip();
  };
  const signedInRef = useRef(false);
  const closedRef = useRef(false);
  const aliveRef = useRef(true);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // One bridge per machine, keyed on the machine (a rebuilt pin keeps its key),
  // so the poll and success effects do not restart on every parent render.
  const pinRef = useRef(pin);
  pinRef.current = pin;
  const pinKey = pin?.key ?? null;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const api = useMemo(() => pinnedProviderInstances(pinRef.current), [pinKey]);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const applyLogin = useCallback((next: ProviderLoginStatus) => {
    loginRef.current = next;
    if (!aliveRef.current) {
      // Closed while the start was in flight: the unmount cleanup had no
      // login to stop yet, so stop this one now.
      if (isProviderLoginLive(next)) void api?.loginCancel?.({ loginId: next.loginId }).catch(() => undefined);
      return;
    }
    setLogin(next);
    if (next.state === "succeeded") {
      changedRef.current = true;
      signedInRef.current = true;
      setSignedInAs(next.email ?? null);
      setPhase("success");
    } else if (next.state === "failed") {
      changedRef.current = true;
      setPhase("failed");
    }
  }, [api]);

  // A sign-in left running behind a closed sheet would hold the CLI open on
  // the account's machine until its timeout. Stop it ONLY on actual unmount
  // (never when `api` / `pin` identity rebuilds mid-flow).
  const apiRef = useRef(api);
  apiRef.current = api;
  useEffect(() => () => {
    const open = loginRef.current;
    if (open && isProviderLoginLive(open)) void apiRef.current?.loginCancel?.({ loginId: open.loginId }).catch(() => undefined);
  }, []);

  const close = useCallback(() => {
    if (closedRef.current) return;
    closedRef.current = true;
    onCloseRef.current(changedRef.current, signedInRef.current);
  }, []);

  const startLogin = useCallback(async (id: string) => {
    if (!api || (!api.loginStart && !terminal)) throw new Error(`This ${BRAND.NAME} host cannot run a sign-in from Settings. Update ${BRAND.NAME} on that machine.`);
    const seq = ++startSeqRef.current;
    // A second start (a quick "Try again") supersedes the first; stop the one
    // still running so its CLI does not linger.
    const previous = loginRef.current;
    if (previous && isProviderLoginLive(previous)) {
      void api.loginCancel?.({ loginId: previous.loginId }).catch(() => undefined);
    }
    setError(null);
    setReconnecting(false);
    setCode("");
    setLogin(null);
    loginRef.current = null;
    setSignedInAs(null);
    setPhase("signing");
    // With each start: the choice lapses, and a "Try again" must not go to a computer left out.
    if (useOn && !resuming) {
      await window.ade?.providerLogins?.chooseComputers?.({ provider, where: notOn.size ? whereWithout(useOn, notOn) : null }, pinRef.current).catch((err: unknown) => {
        // Going to every computer is what happens anyway.
        if (notOn.size) throw err;
      });
    }
    // On another machine, or in the hosted web client, the browser is not on
    // the account's computer, so a sign-in that returns to its localhost fails.
    const browserOnHost = isThisMachine && !isWebClientMode();
    if (terminal) {
      if (aliveRef.current && startSeqRef.current === seq) setTerminalId(id);
      return;
    }
    const next = await api.loginStart!({ id, ...(browserOnHost ? {} : { deviceAuth: true }) });
    // A later start replaced this reply; its status is the real one.
    if (seq !== startSeqRef.current) {
      if (isProviderLoginLive(next)) void api.loginCancel?.({ loginId: next.loginId }).catch(() => undefined);
      return;
    }
    applyLogin(next);
  }, [api, applyLogin, isThisMachine, notOn, provider, resuming, terminal, useOn]);

  /** Start (or restart) a sign-in for an account that exists; a failure ends the sheet's attempt. */
  const runLogin = useCallback((id: string) => {
    void startLogin(id).catch((err) => {
      if (!aliveRef.current) return;
      setError(accountStartFailure(err));
      setPhase("failed");
    });
  }, [startLogin]);

  // Poll the host's sign-in while it runs. Pauses while the tab is hidden and
  // survives transient reconnects without collapsing the paste box.
  const pollLoginId = login && isProviderLoginLive(login) ? login.loginId : null;
  useSignInPoll({
    active: phase === "signing" && Boolean(api?.loginStatus && pollLoginId),
    intervalMs: STATUS_POLL_MS,
    onReconnecting: setReconnecting,
    onError: (err) => {
      if (!aliveRef.current || loginRef.current?.loginId !== pollLoginId) return;
      loginRef.current = null;
      setError(providerActionMessage(err, "Lost track of that sign-in."));
      setPhase("failed");
    },
    poll: async () => {
      if (!api?.loginStatus || !pollLoginId) return;
      const next = await api.loginStatus({ loginId: pollLoginId });
      if (!aliveRef.current || loginRef.current?.loginId !== pollLoginId) return;
      applyLogin(next);
    },
  });

  // The account list reads the new login on close; the usage poll is asked
  // for its first reading by naming the account. Once: the refresh publishes
  // a new usage snapshot, and that re-renders the parent.
  const refreshedRef = useRef(false);
  useEffect(() => {
    if (phase !== "success") return;
    const id = instanceIdRef.current;
    if (api && id && !refreshedRef.current) {
      refreshedRef.current = true;
      void api.refresh({ provider, instanceId: id }).catch(() => undefined);
    }
  }, [api, phase, provider]);

  // Create the account, then start its sign-in.
  const startCreate = useCallback(async () => {
    if (!api) {
      setError("Provider accounts are not available in this window.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      // No name: the account is shown by the email it signs in with. A host
      // older than nameless accounts still asks for one; give it the provider's.
      const created = await api.create({ provider }).catch((err: unknown) => {
        if (!providerActionMessage(err, "").includes("needs a label")) throw err;
        return api.create({ provider, label: providerLabel });
      });
      changedRef.current = true;
      instanceIdRef.current = created.instance.id;
      if (!aliveRef.current) return;
      await startLogin(created.instance.id);
    } catch (err) {
      if (!aliveRef.current) return;
      setError(accountStartFailure(err));
      setPhase(instanceIdRef.current ? "failed" : "form");
    } finally {
      if (aliveRef.current) setBusy(false);
    }
  }, [api, provider, providerLabel, startLogin]);

  // Reopening sign-in for an account that already exists, or one of several computers.
  const startedRef = useRef(false);
  useEffect(() => {
    if ((!resuming && !queued && !terminal) || startedRef.current) return;
    startedRef.current = true;
    if (instanceIdRef.current) runLogin(instanceIdRef.current);
    else void startCreate();
  }, [queued, resuming, runLogin, startCreate, terminal]);

  const tryAgain = useCallback(() => {
    const id = instanceIdRef.current;
    if (id) runLogin(id);
  }, [runLogin]);

  const submitCode = useCallback(async () => {
    const current = loginRef.current;
    if (!api?.loginSubmitCode || !current || !code.trim()) return;
    const loginId = current.loginId;
    const trimmed = code.trim();
    setSubmitting(true);
    setError(null);
    try {
      const next = await retryTransientSignInCall(
        () => api.loginSubmitCode!({ loginId, code: trimmed }),
        {
          isCancelled: () => !aliveRef.current || loginRef.current?.loginId !== loginId,
          onRetry: () => {
            if (aliveRef.current) setReconnecting(true);
          },
        },
      );
      if (!aliveRef.current || loginRef.current?.loginId !== loginId) return;
      setReconnecting(false);
      applyLogin(next);
      setCode("");
    } catch (err) {
      if (aliveRef.current) {
        setReconnecting(false);
        setError(providerActionMessage(err, "That code was not accepted."));
      }
    } finally {
      if (aliveRef.current) setSubmitting(false);
    }
  }, [api, applyLogin, code]);

  // An account is called by its email. One that has never signed in has none
  // yet: the machine's own login is just "the provider" to the person signing
  // in (first run, the provider card), any other is "this account".
  const explicitExpected = expectedEmail?.trim() || null;
  const existingName = existingInstance
    ? existingInstance.account?.email?.trim() || (existingInstance.isDefault ? providerLabel : null)
    : null;
  const accountName = explicitExpected ?? existingName ?? "this account";
  // The account ADE knew before: an explicit target (e.g. restoring a replaced
  // login into a copy slot), else the existing account being signed in again.
  const expectedAccount = explicitExpected ?? existingInstance?.account?.email?.trim() ?? null;
  const signedInEmail = signedInAs?.trim() || null;
  const wrongAccount = phase === "success" && signInAccountMismatch(expectedAccount, signedInEmail);
  // The header already names the target computer on a remote sign-in.
  const title = phase === "form"
    ? isThisMachine ? "Add a new account to this computer" : "Add a new account"
    : resuming ? `Sign in to ${explicitExpected ?? existingName ?? providerLabel}` : `Add a ${providerLabel} account`;
  const host = linkHost(login?.url ?? null);

  const stage: SignInStage = phase === "form"
    ? "form"
    : phase === "success"
      ? wrongAccount ? "mismatch" : "done"
      : phase === "failed"
        ? "failed"
        : !login
          ? "starting"
          : login.state === "verifying" || isCheckingCode(login) ? "verifying" : "waiting";
  useSuccessHold(stage, close);

  const view: SignInSheetView = {
    stage,
    verifyingHint: verifyingHintFor(login),
    url: login?.url ?? null,
    deviceCode: login?.deviceCode ?? null,
    codeHint: login?.deviceCode
      ? "On the page, choose the account you want, then enter the code."
      : `${host ?? providerLabel} opens in your browser. Choose the account you want, then approve.`,
    paste: login?.awaitingCode
      ? {
          label: "Did the page show a code? Paste it here.",
          value: code,
          onChange: setCode,
          onSubmit: () => void submitCode(),
          submitting,
        }
      : null,
    output: login?.output ?? "",
    expectedAccount,
    account: signedInEmail,
    error: phase === "failed" && !login ? null : error,
    reconnecting,
    failure: phase === "failed"
      ? {
          title: !login && error ? "The sign-in could not start." : login?.state === "cancelled" ? "The sign-in was stopped." : "Sign-in did not complete.",
          detail: !login && error
            ? error
            : login?.message ?? `${BRAND.NAME} found no working login for ${accountName}. ${providerLabel} saves it only after you approve in the browser.`,
          stopped: login?.state === "cancelled",
          extra: existingInstance ? (
            <span className="ade-sis-hint">
              Now: {[existingInstance.account?.email, accountIdentityLine(existingInstance)].filter(Boolean).join(" · ")}
            </span>
          ) : null,
        }
      : null,
    accountNote: (
      <p className="m-0 text-[12px] leading-[17px] text-muted-fg [overflow-wrap:anywhere] text-pretty">
        {expectedAccount
          ? <>Pick <span data-ph-mask="">{expectedAccount}</span> when {providerLabel} opens.</>
          : `${providerLabel} opens in your browser so you can pick an account.`}
      </p>
    ),
    form: useOn ? (
      <UseItOn
        computers={useOn}
        off={notOn}
        onToggle={(id) => setNotOn((current) => {
          const next = new Set(current);
          if (!next.delete(id)) next.add(id);
          return next;
        })}
      />
    ) : null,
  };

  if (terminalId) return (
    <ProviderTerminalSignInSheet provider={provider} pin={pin} machineName={machineName} instanceId={terminalId}
      expectedEmail={expectedAccount} onClose={(ok, savedKey) => {
        if (savedKey) apiKeySaved();
        if (ok) changedRef.current = true;
        onClose(changedRef.current, ok);
      }} />
  );
  return (
    <SignInSheetFrame
      providerId={provider}
      providerLabel={providerLabel}
      title={title}
      machine={{ pin, isThisMachine, machineName }}
      view={view}
      onApiKeySaved={apiKeySaved}
      onClose={close}
      onTryAgain={tryAgain}
      onKeep={close}
      continueAction={{ label: busy ? "Starting…" : "Continue to sign-in", onClick: () => existingInstance ? runLogin(existingInstance.id) : void startCreate(), disabled: busy }}
      closeLabel="Close add account"
    />
  );
}

/** What the account sheet opens on: an existing account, or a new one, optionally meant for one login. */
export type AccountSignInTarget = {
  existing: ProviderInstance | null;
  email?: string;
  /** Another computer than the page's. */
  machine?: SignInMachine;
};

/**
 * Hosts the account sheet for one provider on the Settings page's machine
 * (`useSettingsMachineScope`; first setup provides the same scope): `open`
 * shows it, `element` goes anywhere in the tree. `onChanged` runs after a
 * close that wrote something.
 */
export function useAccountSignInSheet({
  provider,
  providerLabel,
  useOn = null,
  onChanged,
}: {
  provider: ProviderInstanceProvider;
  providerLabel: string;
  useOn?: readonly SignInComputer[] | null;
  /** `signedIn` is true only when the sign-in succeeded; `at` is the machine it ran on. */
  onChanged: (signedIn: boolean, at: OpenProjectBinding | null) => void;
}): {
  open: (target: AccountSignInTarget) => void;
  /** Several computers, one after another. */
  openEach: (targets: readonly AccountSignInTarget[]) => void;
  element: React.ReactNode;
} {
  const { pin, isThisMachine, machineName } = useSettingsMachineScope();
  const queue = useSignInQueue<AccountSignInTarget>();
  const { current: target, open: openEach } = queue;
  const open = useCallback((next: AccountSignInTarget) => openEach([next]), [openEach]);
  const element = target ? queue.frame(
    <AccountSignInSheet
      // A new target is a new sheet, never the old one's state.
      key={`${target.machine?.pin?.key ?? ""}:${target.existing?.id ?? `new:${target.email ?? ""}`}:${target.email ?? ""}`}
      provider={provider}
      providerLabel={providerLabel}
      existingInstance={target.existing}
      expectedEmail={target.email}
      useOn={target.machine ? null : useOn}
      {...(target.machine ?? { pin, isThisMachine, machineName })}
      onClose={(changed, signedIn) => {
        queue.end(signedIn === true);
        if (changed) onChanged(signedIn === true, target.machine ? target.machine.pin : pin);
      }}
    />,
  ) : null;
  return { open, openEach, element };
}
