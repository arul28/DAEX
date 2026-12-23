import { useEffect, useState } from "react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { useLocation, useNavigate } from "react-router-dom";
import { create } from "zustand";
import { CaretDown, CircleNotch, GithubLogo } from "@phosphor-icons/react";
import type { CloudUpstreamGithub } from "../../../../../account-directory/src/cloud/contract";
import { runAccountCall, useAdeCloudAccountRead } from "../../lib/adeCloudAccountRead";
import { openExternalUrl } from "../../lib/openExternal";
import { isWebClientMode } from "../../lib/webClientMode";
import { registerAccountOwnedCache } from "../../state/accountOwnedCaches";
import { showToast } from "../app/toast/toastStore";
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
/** The web's own address: GitHub sends the person back to it with these. */
const RETURN_PARAM = "githubSignIn";

function refused(message: string | undefined, denied = false): void {
  showToast({
    tone: denied ? "info" : "error",
    report: false,
    title: "GitHub isn't connected",
    message: denied ? "You stopped it on GitHub." : message ?? "Try again.",
  });
}

async function readGithub(): Promise<void> {
  const answer = await runAccountCall({ call: "upstreamGithub" });
  if (answer?.ok) useStore.setState({ github: answer.result });
}

/** Until the sign-in ends, a newer one takes its place, or another account signs in to DAEX. */
async function waitForSignIn(id: string): Promise<void> {
  while (useStore.getState().signIn?.id === id) {
    await new Promise((done) => window.setTimeout(done, SIGN_IN_POLL_MS));
    if (useStore.getState().signIn?.id !== id) return;
    const answer = await runAccountCall({ call: "upstreamGithubSignIn", id });
    // One read that fails says nothing about the sign-in.
    if (!answer || (!answer.ok && answer.status !== 404) || (answer.ok && answer.result.status === "pending")) continue;
    if (answer.ok && answer.result.status === "done") await readGithub();
    if (useStore.getState().signIn?.id !== id) return;
    useStore.setState({ signIn: null });
    if (answer.ok && answer.result.status === "failed") refused(undefined, answer.result.denied);
  }
}

async function connect(pickAccount: boolean): Promise<void> {
  const web = isWebClientMode();
  const answer = await runAccountCall({
    call: "upstreamGithubConnect",
    start: { client: web ? "web" : "desktop", pickAccount, ...(web ? { returnTo: `${window.location.origin}${window.location.pathname}` } : {}) },
  });
  if (!answer?.ok) return refused(answer?.message);
  const { signInId, authorizeUrl } = answer.result;
  if (web) return window.location.assign(authorizeUrl);
  useStore.setState({ signIn: { id: signInId, url: authorizeUrl } });
  openExternalUrl(authorizeUrl);
  void waitForSignIn(signInId);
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
    await connect(false);
    // The web leaves for GitHub: its button stays busy until the page is gone.
    if (!isWebClientMode()) setStarting(false);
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
    const answer = await runAccountCall({ call: "upstreamGithubDisconnect" });
    if (answer?.ok) await readGithub();
    else showToast({ tone: "error", report: false, title: "Couldn't disconnect GitHub", message: answer?.message ?? "Try again." });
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
    if (!params.get(RETURN_PARAM)?.startsWith("gu_")) return;
    const status = params.get("status");
    params.delete(RETURN_PARAM);
    params.delete("status");
    navigate({ pathname, search: params.toString() }, { replace: true });
    if (status !== "ok") refused(undefined, status === "denied");
  }, [navigate, pathname, search]);
}
