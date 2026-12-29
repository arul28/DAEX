/**
 * React state for GitHub Copilot multi-account OAuth across Desktop, Hosted Web,
 * and awake DAEX Cloud computers. Reads go through `window.ade.ai.copilotAccounts*`
 * and never wake sleeping Cloud computers.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { OpenProjectBinding } from "../../../../../shared/types";
import type {
  CopilotGithubAccountSummary,
  CopilotMachineAccountsSnapshot,
} from "../../../../../shared/types/copilotAccounts";
import type { WhereScope } from "../../../../../shared/whereScope";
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
  setDefault: (githubUserId: number | null) => Promise<boolean>;
};

const changeListeners = new Set<() => void>();

export function announceCopilotAccountsChanged(): void {
  for (const listener of changeListeners) listener();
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

export function activeCopilotDefault(
  accounts: readonly CopilotGithubAccountSummary[],
  defaultGithubUserId: number | null,
): CopilotGithubAccountSummary | null {
  const activeHere = accounts.filter((account) => account.state === "active" && account.availableHere);
  if (!activeHere.length) return null;
  return (defaultGithubUserId != null ? activeHere.find((account) => account.githubUserId === defaultGithubUserId) : null)
    ?? activeHere[0]!;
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
  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;
  const pinRef = useRef(pin);
  pinRef.current = pin;
  const pinKey = pin?.key ?? "";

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
    const stamp = accountReadStamp();
    setLoading((current) => current || snapshot === null);
    try {
      const next = await api({ force }, pinRef.current);
      if (!mountedRef.current || !isAccountReadCurrent(stamp)) return;
      setSnapshot(next);
      setError(next.error ?? null);
    } catch (err) {
      if (!mountedRef.current || !isAccountReadCurrent(stamp)) return;
      setError(providerActionMessage(err, "Couldn't load GitHub Copilot accounts."));
    } finally {
      if (mountedRef.current && isAccountReadCurrent(stamp)) setLoading(false);
    }
  }, [pinKey, snapshot]);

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
    const listener = () => { void reload(true); };
    changeListeners.add(listener);
    return () => { changeListeners.delete(listener); };
  }, [enabled, reload]);

  const pollSignIn = useCallback((signInId: string, startedAt: number) => {
    stopPolling();
    const read = window.ade?.ai?.copilotAccountsSignInRead;
    if (!read) return;
    pollTimerRef.current = window.setTimeout(async () => {
      pollTimerRef.current = null;
      if (!mountedRef.current) return;
      try {
        const res = await read({ signInId }, pinRef.current);
        if (!mountedRef.current) return;
        if (res.status === "done") {
          setSigningIn(null);
          setError(null);
          await reload(true);
          announceCopilotAccountsChanged();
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
        if (!mountedRef.current) return;
        setSigningIn(null);
        setError(providerActionMessage(err, "Couldn't check GitHub sign-in status."));
        return;
      }
      if (Date.now() - startedAt < SIGN_IN_POLL_MAX_MS) {
        pollSignIn(signInId, startedAt);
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
        await reload(true);
        announceCopilotAccountsChanged();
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
    setBusy("reuse");
    setError(null);
    try {
      const next = await api(pinRef.current);
      if (!mountedRef.current) return true;
      setSnapshot((current) => current ? { ...current, ...next, accountReachable: true } : {
        ...next,
        defaultGithubUserId: null,
        localCopilotLogin: null,
        localGhLogin: null,
        accountReachable: true,
      });
      announceCopilotAccountsChanged();
      onChangedRef.current?.();
      return true;
    } catch (err) {
      if (mountedRef.current) setError(providerActionMessage(err, "Couldn't enable your connected GitHub account."));
      return false;
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  }, [pinKey]);

  const startSignIn = useCallback(async (): Promise<void> => {
    const api = window.ade?.ai?.copilotAccountsSignInStart;
    if (!api) return;
    setBusy("start");
    setError(null);
    try {
      const web = isWebClientMode();
      const returnTo = web && typeof window !== "undefined" ? window.location.href : undefined;
      const started = await api({ client: web ? "web" : "desktop", ...(returnTo ? { returnTo } : {}) }, pinRef.current);
      if (!mountedRef.current) return;
      if (web && typeof window !== "undefined") {
        window.location.assign(started.authorizeUrl);
        return;
      }
      setSigningIn({ signInId: started.signInId, authorizeUrl: started.authorizeUrl });
      openExternalUrl(started.authorizeUrl);
      pollSignIn(started.signInId, Date.now());
    } catch (err) {
      if (mountedRef.current) setError(providerActionMessage(err, "Couldn't start GitHub sign-in."));
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  }, [pinKey, pollSignIn]);

  const cancelSignIn = useCallback(() => {
    stopPolling();
    setSigningIn(null);
  }, [stopPolling]);

  const setWhere = useCallback(async (githubUserId: number, where: WhereScope): Promise<boolean> => {
    const api = window.ade?.ai?.copilotAccountsSetWhere;
    if (!api) return false;
    setBusy(`where:${githubUserId}`);
    setError(null);
    try {
      const next = await api({ githubUserId, where }, pinRef.current);
      if (!mountedRef.current) return true;
      setSnapshot((current) => current ? { ...current, ...next } : null);
      announceCopilotAccountsChanged();
      onChangedRef.current?.();
      return true;
    } catch (err) {
      if (mountedRef.current) setError(providerActionMessage(err, "Couldn't update where this account is used."));
      return false;
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  }, [pinKey]);

  const removeAccount = useCallback(async (githubUserId: number): Promise<boolean> => {
    const api = window.ade?.ai?.copilotAccountsRemove;
    if (!api) return false;
    setBusy(`remove:${githubUserId}`);
    setError(null);
    try {
      const next = await api({ githubUserId }, pinRef.current);
      if (!mountedRef.current) return true;
      setSnapshot((current) => current ? {
        ...current,
        ...next,
        defaultGithubUserId: current.defaultGithubUserId === githubUserId ? null : current.defaultGithubUserId,
      } : null);
      announceCopilotAccountsChanged();
      onChangedRef.current?.();
      return true;
    } catch (err) {
      if (mountedRef.current) setError(providerActionMessage(err, "Couldn't disconnect this GitHub account."));
      return false;
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  }, [pinKey]);

  const setDefault = useCallback(async (githubUserId: number | null): Promise<boolean> => {
    const api = window.ade?.ai?.copilotAccountsSetDefault;
    if (!api) return false;
    setBusy(`default:${githubUserId ?? "auto"}`);
    setError(null);
    try {
      const next = await api({ githubUserId }, pinRef.current);
      if (!mountedRef.current) return true;
      setSnapshot(next);
      announceCopilotAccountsChanged();
      onChangedRef.current?.();
      return true;
    } catch (err) {
      if (mountedRef.current) setError(providerActionMessage(err, "Couldn't switch the active Copilot account."));
      return false;
    } finally {
      if (mountedRef.current) setBusy(null);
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
    setDefault,
  };
}
