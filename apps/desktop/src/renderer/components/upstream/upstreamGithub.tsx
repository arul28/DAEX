import { useEffect, useState } from "react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { useLocation, useNavigate } from "react-router-dom";
import { create } from "zustand";
import { CaretDown, CircleNotch, GithubLogo } from "@phosphor-icons/react";
import type { CloudUpstreamGithub } from "../../../../../account-directory/src/cloud/contract";
import { BRAND } from "../../../shared/brand";
import { runAccountCall, useAdeCloudAccountRead } from "../../lib/adeCloudAccountRead";
import { openExternalUrl } from "../../lib/openExternal";
import { isWebClientMode } from "../../lib/webClientMode";
import { registerAccountOwnedCache } from "../../state/accountOwnedCaches";
import { accountReadStamp, isAccountReadCurrent } from "../../state/accountScopedStorage";
import { GITHUB_SIGN_IN_PARAM, GITHUB_SIGN_IN_STATUS_PARAM } from "../../webclient/shell/githubCloudLink";
import { READABLE_TOAST_DURATION_MS, showToast } from "../app/toast/toastStore";
import { Button } from "../ui/Button";
import { MENU_CONTENT_CLASS, MENU_ITEM_CLASS } from "../ui/paneMenuTokens";
import { usePortalContainer } from "../ui/portalContainer";

/**
 * The GitHub account that opens the person's pull requests. Most accounts keep
 * a GitHub login that does it, and see nothing of this. The others connect one
 * here, once, before their first task.
 */

/** `signIn`: GitHub's page is open in the browser, and DAEX waits for its answer. */
type GithubStore = { github: CloudUpstreamGithub | null; signIn: { id: string; url: string } | null };
const useStore = create<GithubStore>(() => ({ github: null, signIn: null }));
registerAccountOwnedCache("upstream: github", () => useStore.setState({ github: null, signIn: null }));

const SIGN_IN_POLL_MS = 2_000;
/** A page that stays open on GitHub is asked about less often. */
const SIGN_IN_SLOW_AFTER_MS = 10 * 60_000;
const SIGN_IN_SLOW_POLL_MS = 10_000;

const STOPPED = "You stopped it on GitHub.";
const EXPIRED = "The GitHub page was open too long. Try again.";

function refused(message = "Try again."): void {
  showToast({ tone: message === STOPPED ? "info" : "error", report: false, title: "GitHub isn't connected", message });
}

/** False: no answer, or it is about an account that signed out of DAEX since. */
async function readGithub(): Promise<boolean> {
  const stamp = accountReadStamp();
  const answer = await runAccountCall({ call: "upstreamGithub" });
  if (!answer?.ok || !isAccountReadCurrent(stamp)) return false;
  useStore.setState({ github: answer.result });
  return true;
}

/** Until the sign-in ends, a newer one takes its place, or another account signs in to DAEX. */
async function waitForSignIn(id: string): Promise<void> {
  const slowAt = Date.now() + SIGN_IN_SLOW_AFTER_MS;
  while (useStore.getState().signIn?.id === id) {
    await new Promise((done) => window.setTimeout(done, Date.now() < slowAt ? SIGN_IN_POLL_MS : SIGN_IN_SLOW_POLL_MS));
    if (useStore.getState().signIn?.id !== id) return;
    const answer = await runAccountCall({ call: "upstreamGithubSignIn", id });
    // One read that fails says nothing about the sign-in.
    if (!answer || (!answer.ok && answer.status !== 404) || (answer.ok && answer.result.status === "pending")) continue;
    // Without the account's new state the page would ask to connect again: the next round reads it.
    if (answer.ok && answer.result.status === "done" && !await readGithub()) continue;
    if (useStore.getState().signIn?.id !== id) return;
    useStore.setState({ signIn: null });
    if (!answer.ok || answer.result.status === "expired") refused(EXPIRED);
    else if (answer.result.status === "failed") refused(answer.result.denied ? STOPPED : undefined);
  }
}

/** True when this page goes to GitHub: on the web, unless the start failed. */
async function connect(pickAccount: boolean): Promise<boolean> {
  const web = isWebClientMode();
  const stamp = accountReadStamp();
  const answer = await runAccountCall({
    call: "upstreamGithubConnect",
    start: { client: web ? "web" : "desktop", pickAccount, ...(web ? { returnTo: `${window.location.origin}${window.location.pathname}` } : {}) },
  });
  if (!isAccountReadCurrent(stamp)) return false;
  if (!answer?.ok) {
    refused(answer?.message);
    return false;
  }
  const { signInId, authorizeUrl } = answer.result;
  if (web) {
    window.location.assign(authorizeUrl);
    return true;
  }
  useStore.setState({ signIn: { id: signInId, url: authorizeUrl } });
  openExternalUrl(authorizeUrl);
  void waitForSignIn(signInId);
  return false;
}

/** `needed`: nothing can open a pull request for the person yet. Null while DAEX finds out. */
export function useUpstreamGithub(enabled = true): { needed: boolean | null; ended: boolean; login: string | null; waiting: boolean } {
  const { github, signIn } = useStore();
  const { state } = useAdeCloudAccountRead(enabled ? { call: "upstreamGithub" } : null);
  useEffect(() => {
    if (state.data) useStore.setState({ github: state.data });
  }, [state.data]);
  // A read that failed stops nobody: the agent says what it could not do.
  const unknown = state.status === "failed" || state.status === "unsupported";
  const known = github ?? state.data;
  return {
    needed: known ? known.state === "none" || known.state === "ended" : unknown ? false : null,
    ended: known?.state === "ended",
    login: known?.state === "connected" ? known.login : null,
    waiting: signIn != null,
  };
}

/** Connects the person's GitHub. While GitHub waits for them, it opens GitHub's page again. */
export function ConnectGithubButton({ size = "md" }: { size?: "sm" | "md" }) {
  const signIn = useStore((store) => store.signIn);
  const [starting, setStarting] = useState(false);
  const start = async () => {
    if (signIn) return openExternalUrl(signIn.url);
    setStarting(true);
    // The web leaves for GitHub: its button stays busy until the page is gone.
    if (!await connect(false)) setStarting(false);
  };
  return (
    <Button variant="primary" size={size} casing="sentence" className="gap-1.5" disabled={starting} aria-busy={starting} onClick={() => void start()}>
      {starting ? <CircleNotch size={13} className="animate-spin" /> : <GithubLogo size={14} weight="fill" />}
      {signIn ? "Open GitHub again" : "Connect GitHub"}
    </Button>
  );
}

/** Whose GitHub account the pull request comes from, with the ways to change it. */
export function GithubAccountMenu({ login }: { login: string }) {
  const container = usePortalContainer();
  const disconnect = async () => {
    const stamp = accountReadStamp();
    const answer = await runAccountCall({ call: "upstreamGithubDisconnect" });
    if (!isAccountReadCurrent(stamp)) return;
    if (!answer?.ok) {
      showToast({ tone: "error", report: false, title: "Couldn't disconnect GitHub", message: answer?.message ?? "Try again." });
      return;
    }
    useStore.setState({ github: { state: "none", login: null, githubId: null }, signIn: null });
    void readGithub();
    const { deletedAtGitHub, revokeAtGitHubUrl } = answer.result;
    if (deletedAtGitHub) return;
    showToast({
      tone: "warning",
      report: false,
      title: "GitHub is disconnected",
      message: `GitHub did not confirm it. Remove ${BRAND.UPSTREAM_NAME} on GitHub too.`,
      durationMs: READABLE_TOAST_DURATION_MS,
      actions: [{ label: "Open GitHub", onClick: () => openExternalUrl(revokeAtGitHubUrl) }],
    });
  };
  return (
    <DropdownMenu.Root modal={false}>
      <DropdownMenu.Trigger asChild>
        <Button variant="ghost" casing="sentence" className="gap-1.5 px-2.5" aria-label={`Pull requests come from ${login} on GitHub`}>
          <GithubLogo size={14} weight="fill" />
          <span className="max-w-[140px] truncate">{login}</span>
          <CaretDown size={9} weight="bold" aria-hidden />
        </Button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal container={container ?? undefined}>
        <DropdownMenu.Content side="top" align="end" sideOffset={6} className={MENU_CONTENT_CLASS}>
          <DropdownMenu.Item className={MENU_ITEM_CLASS} onSelect={() => void connect(true)}>Use another GitHub account</DropdownMenu.Item>
          <DropdownMenu.Item className={MENU_ITEM_CLASS} onSelect={() => void disconnect()}>Disconnect</DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

/** The web comes back from GitHub on this page: its address is cleaned, and a sign-in that failed says so. */
export function useGithubReturn(): void {
  const { pathname, search } = useLocation();
  const navigate = useNavigate();
  useEffect(() => {
    const params = new URLSearchParams(search);
    if (!params.get(GITHUB_SIGN_IN_PARAM)?.startsWith("gu_")) return;
    const status = params.get(GITHUB_SIGN_IN_STATUS_PARAM);
    params.delete(GITHUB_SIGN_IN_PARAM);
    params.delete(GITHUB_SIGN_IN_STATUS_PARAM);
    navigate({ pathname, search: params.toString() }, { replace: true });
    if (status !== "ok") refused(status === "denied" ? STOPPED : status === "expired" ? EXPIRED : undefined);
  }, [navigate, pathname, search]);
}
