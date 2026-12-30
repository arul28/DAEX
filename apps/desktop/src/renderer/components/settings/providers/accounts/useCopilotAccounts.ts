/**
 * React state for GitHub Copilot multi-account OAuth across Desktop, Hosted Web,
 * and awake DAEX Cloud computers. Reads go through `window.ade.ai.copilotAccounts*`
 * and never wake sleeping Cloud computers.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { OpenProjectBinding } from "../../../../../shared/types";
import {
  type CopilotAccountsSetWhereArgs,
  type CopilotGithubAccountsResponse,
  type CopilotGithubAccountSummary,
  type CopilotMachineAccountsSnapshot,
} from "../../../../../shared/types/copilotAccounts";
import { DAEX_CLOUD_WHERE_KEY, type WhereScope } from "../../../../../shared/whereScope";
import { openExternalUrl } from "../../../../lib/openExternal";
import { isWebClientMode } from "../../../../lib/webClientMode";
import { accountReadStamp, isAccountReadCurrent } from "../../../../state/accountScopedStorage";
import { providerActionMessage } from "../providerErrorMessage";

const SIGN_IN_POLL_MS = 1_500;
const SIGN_IN_POLL_MAX_MS = 5 * 60_000;

export type CopilotAccountsFlow = {
  snapshot: CopilotMachineAccountsSnapshot | null;
  loading: boolean;
  error: string | null;
  busy: string | null;
  signingIn: { signInId: string; authorizeUrl: string } | null;
  reload: (force?: boolean) => Promise<void>;
  reuseGithub: () => Promise<boolean>;
  startSignIn: () => Promise<void>;
  cancelSignIn: () => void;
  setWhere: (githubUserId: number, where: WhereScope) => Promise<boolean>;
  removeAccount: (githubUserId: number) => Promise<boolean>;
  /** New chats on one place (`targetKey`: a computer's key, or `DAEX_CLOUD_WHERE_KEY`). Chats that run keep their account. */
  toggleEnabled: (account: CopilotGithubAccountSummary, targetKey: string, enabled: boolean, knownMachineKeys?: readonly string[]) => Promise<boolean>;
  /** `isCloud`: the account-wide default for DAEX Cloud. Otherwise the pinned computer's own default. */
  setDefault: (githubUserId: number | null, options?: {
    isCloud?: boolean;
    /** Release the selected place's external key only after GitHub confirms the chosen account. */
    clearApiDefault?: () => Promise<boolean>;
  }) => Promise<boolean>;
};

const changeListeners = new Set<() => Promise<void>>();

/** Settles when every open Copilot view has read its accounts again. */
export async function announceCopilotAccountsChanged(): Promise<void> {
  await Promise.all([...changeListeners].map((listener) => listener()));
}

/**
 * A write answers for the account, not for a computer, so its `availableHere`
 * is not this view's. Keep the one on screen until the next read.
 */
function applyWrite(
  current: CopilotMachineAccountsSnapshot,
  next: CopilotGithubAccountsResponse,
): CopilotMachineAccountsSnapshot {
  const here = new Map(current.accounts.map((account) => [account.githubUserId, account.availableHere]));
  return {
    ...current,
    ...next,
    accounts: next.accounts.map((account) => ({
      ...account,
      availableHere: here.get(account.githubUserId) ?? account.availableHere,
    })),
  };
}

export function copilotLoginSummary(snapshot: CopilotMachineAccountsSnapshot | null): string {
  if (!snapshot) return "Checking…";
  const activeHere = snapshot.accounts.filter((account) => account.state === "active" && account.availableHere);
  if (activeHere.length > 1) return `${activeHere.length} accounts`;
  if (activeHere.length === 1) return `@${activeHere[0]!.login}`;
  if (snapshot.localCopilotLogin) return `@${snapshot.localCopilotLogin}`;
  if (snapshot.localGhLogin) return `@${snapshot.localGhLogin}`;
  if (snapshot.accounts.some((account) => account.state === "needs_reauth" && account.availableHere)) {
    return "Sign-in expired";
  }
  return "Not signed in";
}

/** The account new chats on this computer start on: the chosen one, else the first that is on here. */
export function activeCopilotDefault(
  accounts: readonly CopilotGithubAccountSummary[],
  defaultGithubUserId: number | null,
): CopilotGithubAccountSummary | null {
  const usable = accounts.filter((account) => account.state === "active" && account.availableHere);
  return usable.find((account) => account.githubUserId === defaultGithubUserId) ?? usable[0] ?? null;
}

/** The same for new chats on DAEX Cloud. */
export function activeCopilotCloudDefault(
  accounts: readonly CopilotGithubAccountSummary[],
  defaultCloudGithubUserId: number | null,
): CopilotGithubAccountSummary | null {
  const usable = accounts.filter((account) => account.state === "active" && account.availableOnCloud);
  return usable.find((account) => account.githubUserId === defaultCloudGithubUserId) ?? usable[0] ?? null;
}

export function useCopilotAccounts(options: {
  pin: OpenProjectBinding | null;
  enabled?: boolean;
  onChanged?: () => void;
}): CopilotAccountsFlow {
  const { pin, enabled = true, onChanged } = options;
  const [snapshot, setSnapshot] = useState<CopilotMachineAccountsSnapshot | null>(null);
  const [loading, setLoading] = useState(enabled);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [signingIn, setSigningIn] = useState<{ signInId: string; authorizeUrl: string } | null>(null);
  const mountedRef = useRef(true);
  const pollTimerRef = useRef<number | null>(null);
  const requestSeqRef = useRef(0);
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;
  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;
  const pinRef = useRef(pin);
  pinRef.current = pin;
  const pinKey = pin?.key ?? "";
  const isCurrentTarget = (stamp: ReturnType<typeof accountReadStamp>, startPinKey: string) =>
    mountedRef.current && isAccountReadCurrent(stamp) && (pinRef.current?.key ?? "") === startPinKey;

  const stopPolling = useCallback(() => {
    if (pollTimerRef.current !== null) {
      window.clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  const reload = useCallback(async (force = false) => {
    const api = window.ade?.ai?.copilotAccountsList;
    if (!api) {
      setLoading(false);
      return;
    }
    const seq = ++requestSeqRef.current;
    const stamp = accountReadStamp();
    const startPinKey = pinRef.current?.key ?? "";
    setLoading((current) => current || snapshotRef.current === null);
    try {
      const next = await api({ force }, pinRef.current);
      if (seq !== requestSeqRef.current || !isCurrentTarget(stamp, startPinKey)) return;
      setSnapshot(next);
      setError(next.error ?? null);
    } catch (err) {
      if (seq !== requestSeqRef.current || !isCurrentTarget(stamp, startPinKey)) return;
      setError(providerActionMessage(err, "Couldn't load GitHub Copilot accounts."));
    } finally {
      if (seq === requestSeqRef.current && isCurrentTarget(stamp, startPinKey)) setLoading(false);
    }
  }, [pinKey]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stopPolling();
    };
  }, [stopPolling]);

  useEffect(() => {
    if (!enabled) return;
    void reload(false);
  }, [enabled, pinKey]);

  useEffect(() => {
    if (!enabled) return;
    const listener = () => reload(true);
    changeListeners.add(listener);
    return () => { changeListeners.delete(listener); };
  }, [enabled, reload]);

  const pollSignIn = useCallback((signInId: string, startedAt: number, stamp = accountReadStamp(), startPinKey = pinRef.current?.key ?? "") => {
    stopPolling();
    const read = window.ade?.ai?.copilotAccountsSignInRead;
    if (!read) return;
    pollTimerRef.current = window.setTimeout(async () => {
      pollTimerRef.current = null;
      if (!isCurrentTarget(stamp, startPinKey)) return;
      try {
        const res = await read({ signInId }, pinRef.current);
        if (!isCurrentTarget(stamp, startPinKey)) return;
        if (res.status === "done") {
          setSigningIn(null);
          setError(null);
          await announceCopilotAccountsChanged();
          onChangedRef.current?.();
          return;
        }
        if (res.status === "failed" || res.status === "expired") {
          setSigningIn(null);
          setError(res.status === "expired"
            ? "That GitHub sign-in expired. Try again."
            : res.resultCode
              ? `GitHub sign-in didn't finish (${res.resultCode}).`
              : "GitHub sign-in didn't finish.");
          return;
        }
      } catch (err) {
        if (!isCurrentTarget(stamp, startPinKey)) return;
        setSigningIn(null);
        setError(providerActionMessage(err, "Couldn't check GitHub sign-in status."));
        return;
      }
      if (Date.now() - startedAt < SIGN_IN_POLL_MAX_MS) {
        pollSignIn(signInId, startedAt, stamp, startPinKey);
      } else {
        setSigningIn(null);
        setError("GitHub sign-in timed out. Try again.");
      }
    }, SIGN_IN_POLL_MS);
  }, [pinKey, reload, stopPolling]);

  // Complete a returning web OAuth redirect (`?copilotSignIn=cs_...`).
  useEffect(() => {
    if (!enabled || !isWebClientMode() || typeof window === "undefined") return;
    const url = new URL(window.location.href);
    const returningId = url.searchParams.get("copilotSignIn");
    if (!returningId) return;
    url.searchParams.delete("copilotSignIn");
    window.history.replaceState(null, "", url.toString());
    const read = window.ade?.ai?.copilotAccountsSignInRead;
    if (!read) return;
    void read({ signInId: returningId }, pinRef.current).then(async (res) => {
      if (!mountedRef.current) return;
      if (res.status === "done") {
        setError(null);
        await announceCopilotAccountsChanged();
        onChangedRef.current?.();
      } else if (res.status === "failed" || res.status === "expired") {
        setError(res.status === "expired"
          ? "That GitHub sign-in expired. Try again."
          : res.resultCode
            ? `GitHub sign-in didn't finish (${res.resultCode}).`
            : "GitHub sign-in didn't finish.");
      } else {
        pollSignIn(returningId, Date.now());
      }
    }, (err) => {
      if (mountedRef.current) setError(providerActionMessage(err, "Couldn't finish GitHub sign-in."));
    });
  }, [enabled, pinKey, pollSignIn, reload]);

  const reuseGithub = useCallback(async (): Promise<boolean> => {
    const api = window.ade?.ai?.copilotAccountsReuseGithub;
    if (!api) return false;
    const stamp = accountReadStamp();
    const startPinKey = pinRef.current?.key ?? "";
    setBusy("reuse");
    setError(null);
    try {
      const next = await api(pinRef.current);
      if (!isCurrentTarget(stamp, startPinKey)) return true;
      setSnapshot((current) => current ? { ...applyWrite(current, next), accountReachable: true } : {
        ...next,
        defaultGithubUserId: null,
        localCopilotLogin: null,
        localGhLogin: null,
        accountReachable: true,
      });
      await announceCopilotAccountsChanged();
      onChangedRef.current?.();
      return true;
    } catch (err) {
      if (isCurrentTarget(stamp, startPinKey)) setError(providerActionMessage(err, "Couldn't enable your connected GitHub account."));
      return false;
    } finally {
      if (isCurrentTarget(stamp, startPinKey)) setBusy(null);
    }
  }, [pinKey]);

  const startSignIn = useCallback(async (): Promise<void> => {
    const api = window.ade?.ai?.copilotAccountsSignInStart;
    if (!api) return;
    const stamp = accountReadStamp();
    const startPinKey = pinRef.current?.key ?? "";
    setBusy("start");
    setError(null);
    try {
      const web = isWebClientMode();
      const returnTo = web && typeof window !== "undefined" ? window.location.href : undefined;
      const started = await api({ client: web ? "web" : "desktop", ...(returnTo ? { returnTo } : {}) }, pinRef.current);
      if (!isCurrentTarget(stamp, startPinKey)) return;
      if (web && typeof window !== "undefined") {
        window.location.assign(started.authorizeUrl);
        return;
      }
      setSigningIn({ signInId: started.signInId, authorizeUrl: started.authorizeUrl });
      openExternalUrl(started.authorizeUrl);
      pollSignIn(started.signInId, Date.now(), stamp, startPinKey);
    } catch (err) {
      if (isCurrentTarget(stamp, startPinKey)) setError(providerActionMessage(err, "Couldn't start GitHub sign-in."));
    } finally {
      if (isCurrentTarget(stamp, startPinKey)) setBusy(null);
    }
  }, [pinKey, pollSignIn]);

  const cancelSignIn = useCallback(() => {
    stopPolling();
    setSigningIn(null);
  }, [stopPolling]);

  const updateWhere = useCallback(async (args: CopilotAccountsSetWhereArgs): Promise<boolean> => {
    const api = window.ade?.ai?.copilotAccountsSetWhere;
    if (!api) return false;
    const stamp = accountReadStamp();
    const startPinKey = pinRef.current?.key ?? "";
    setBusy(`where:${args.githubUserId}`);
    setError(null);
    try {
      const next = await api(args, pinRef.current);
      if (!isCurrentTarget(stamp, startPinKey)) return true;
      setSnapshot((current) => current ? applyWrite(current, next) : null);
      await announceCopilotAccountsChanged();
      onChangedRef.current?.();
      return true;
    } catch (err) {
      if (isCurrentTarget(stamp, startPinKey)) setError(providerActionMessage(err, "Couldn't update where this account is used."));
      return false;
    } finally {
      if (isCurrentTarget(stamp, startPinKey)) setBusy(null);
    }
  }, [pinKey]);

  const setWhere = useCallback((githubUserId: number, where: WhereScope) =>
    updateWhere({ githubUserId, where }), [updateWhere]);

  const removeAccount = useCallback(async (githubUserId: number): Promise<boolean> => {
    const api = window.ade?.ai?.copilotAccountsRemove;
    if (!api) return false;
    const stamp = accountReadStamp();
    const startPinKey = pinRef.current?.key ?? "";
    setBusy(`remove:${githubUserId}`);
    setError(null);
    try {
      const next = await api({ githubUserId }, pinRef.current);
      if (!isCurrentTarget(stamp, startPinKey)) return true;
      setSnapshot((current) => current ? {
        ...applyWrite(current, next),
        defaultGithubUserId: current.defaultGithubUserId === githubUserId ? null : current.defaultGithubUserId,
      } : null);
      await announceCopilotAccountsChanged();
      onChangedRef.current?.();
      return true;
    } catch (err) {
      if (isCurrentTarget(stamp, startPinKey)) setError(providerActionMessage(err, "Couldn't disconnect this GitHub account."));
      return false;
    } finally {
      if (isCurrentTarget(stamp, startPinKey)) setBusy(null);
    }
  }, [pinKey]);

  const toggleEnabled = useCallback(async (
    account: CopilotGithubAccountSummary,
    targetKey: string,
    enabled: boolean,
    knownMachineKeys: readonly string[] = [],
  ): Promise<boolean> => {
    const stamp = accountReadStamp();
    const startPinKey = pinRef.current?.key ?? "";
    const { githubUserId } = account;
    const field = targetKey === DAEX_CLOUD_WHERE_KEY ? "availableOnCloud" : "availableHere";
    // The switch moves at once, and moves back if the write fails.
    const show = (value: boolean) => setSnapshot((current) => current ? {
      ...current,
      accounts: current.accounts.map((entry) => entry.githubUserId === githubUserId ? { ...entry, [field]: value } : entry),
    } : null);
    show(enabled);
    const saved = await updateWhere({ githubUserId, targetKey, enabled, knownMachineKeys });
    if (!saved && isCurrentTarget(stamp, startPinKey)) show(!enabled);
    return saved;
  }, [updateWhere]);

  const setDefault = useCallback<CopilotAccountsFlow["setDefault"]>(async (githubUserId, options) => {
    const isCloud = options?.isCloud === true;
    const api = window.ade?.ai?.copilotAccountsSetDefault;
    if (!api) {
      setError("This computer can’t change the default Copilot account.");
      return false;
    }
    const stamp = accountReadStamp();
    if (!isCurrentTarget(stamp, pinKey)) return false;
    setBusy(`default:${githubUserId ?? "auto"}`);
    setError(null);
    try {
      const next = await api({ githubUserId, ...(isCloud ? { isCloud: true } : {}) }, pinRef.current);
      if (!isCurrentTarget(stamp, pinKey)) return false;
      // The Cloud default is the account's, so its answer may know nothing of this computer.
      setSnapshot((current) => isCloud && current ? { ...current, defaultCloudGithubUserId: next.defaultCloudGithubUserId } : next);
      // The native write can succeed but return an unreachable or changed account.
      // Never release a paid default to an unverified fallback.
      const confirmed = next.accountReachable && !next.error
        && (isCloud ? next.defaultCloudGithubUserId : next.defaultGithubUserId) === githubUserId
        && next.accounts.some((account) => account.githubUserId === githubUserId && account.state === "active"
          && (isCloud ? account.availableOnCloud : account.availableHere));
      const switched = !options?.clearApiDefault || (confirmed && await options.clearApiDefault());
      await announceCopilotAccountsChanged();
      if (!isCurrentTarget(stamp, pinKey)) return false;
      onChangedRef.current?.();
      if (!switched) {
        setError(confirmed
          ? "Copilot saved your GitHub choice, but couldn’t clear the default API key. Check the default and try again."
          : "Couldn’t confirm the GitHub account. The default API key was left in place.");
      }
      return switched;
    } catch (err) {
      if (isCurrentTarget(stamp, pinKey)) setError(providerActionMessage(err, "Couldn't switch the active Copilot account."));
      return false;
    } finally {
      if (isCurrentTarget(stamp, pinKey)) setBusy(null);
    }
  }, [pinKey]);

  return {
    snapshot,
    loading,
    error,
    busy,
    signingIn,
    reload,
    reuseGithub,
    startSignIn,
    cancelSignIn,
    setWhere,
    removeAccount,
    toggleEnabled,
    setDefault,
  };
}
