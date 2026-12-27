import { accountRepoScopeKey } from "../../../shared/accountSettingsScope";
import { BRAND } from "../../../shared/brand";
import { markExpected } from "../../../shared/expectedError";
import { linearWebStateMark } from "../../../shared/linearWebSignIn";
import type { CtoGetLinearOAuthSessionResult, CtoStartLinearOAuthResult, LinearConnectionStatus, OpenProjectBinding } from "../../../shared/types";
import type { CtoCompleteLinearMobileOAuthArgs, CtoStartLinearMobileOAuthResult, CtoStartLinearWebOAuthArgs } from "../../../shared/types/sync";
import { registerAccountOwnedCache } from "../../state/accountOwnedCaches";
import { sameRepositoryNow } from "../../state/accountProjectListStore";
import type { LinearReturnChannelName, LinearReturnMessage } from "../linearReturn/messages";
import { assertComputerTakesChange } from "./connectionWrites";
import type { AdapterInfra } from "./types";

/**
 * Linear's browser sign-in on DAEX Web, with the desktop's contract
 * (`startLinearOAuth`, `getLinearOAuthSession`, `cancelLinearOAuth`).
 *
 * The computer makes the `state` and the PKCE verifier and keeps them, as for
 * the phone. Linear returns to the webhook relay, the relay to
 * `linear-return.html`, and that page says the answer to this browser's tabs.
 * Only the tab that holds the same `state` takes it and hands it to the
 * computer, so another person's approval never connects their workspace here.
 */

const CHANNEL: LinearReturnChannelName = "daex-linear-sign-in";
const START_ACTION = "cto.startLinearWebOAuth";
const DISCONNECT_ACTION = "cto.clearLinearToken";
const SAVE_KEY_ACTION = "cto.setLinearToken";

type SignIn = {
  state: string;
  authUrl: string;
  /** The computer and project it is for. */
  pin: OpenProjectBinding | null | undefined;
  /** Linear's tab. */
  page: Window;
  /** Linear's page was shown in it once. */
  shown: boolean;
  code: string | null;
  saving: Promise<void> | null;
  result: CtoGetLinearOAuthSessionResult | null;
};

/** By session id. Kept here, not in an adapter: a reconnect makes a new one. A reload ends them all. */
const signIns = new Map<string, SignIn>();
registerAccountOwnedCache("linearWebSignIns", () => {
  for (const sessionId of [...signIns.keys()]) endSignIn(sessionId);
});

let channel: BroadcastChannel | null = null;

function listen(): void {
  if (channel) return;
  channel = new BroadcastChannel(CHANNEL);
  channel.onmessage = (event: MessageEvent<LinearReturnMessage>) => {
    const message = event.data;
    if (message.type !== "answer") return;
    for (const [sessionId, signIn] of signIns) {
      if (signIn.state !== message.state) continue;
      channel?.postMessage({ type: "taken", state: signIn.state } satisfies LinearReturnMessage);
      if (signIn.code || signIn.result) return;
      if (message.code) signIn.code = message.code;
      else signIn.result = { status: "failed", error: message.error ?? "Linear did not approve the sign-in." };
      // Save it now: the person can have left the page that reads the session. A read that waits tries again.
      if (signIn.code) void window.ade?.cto?.getLinearOAuthSession?.({ sessionId }, signIn.pin!).catch(() => undefined);
      return;
    }
  };
}

function endSignIn(sessionId: string): void {
  const signIn = signIns.get(sessionId);
  signIns.delete(sessionId);
  signIn?.page.close();
}

/**
 * Shows Linear's page in the tab that `startLinearOAuth` opened, or in a new
 * one when the person closed that tab and asks again. False when `url` is no
 * sign-in's.
 */
export function openLinearSignInPage(url: string): boolean {
  const signIn = [...signIns.values()].find((candidate) => candidate.authUrl === url);
  if (!signIn) return false;
  if (signIn.page.closed) {
    const page = signIn.shown ? window.open("", "_blank") : null;
    if (!page) throw markExpected(new Error("The Linear tab was closed. Try again."), "user");
    page.opener = null;
    signIn.page = page;
  }
  signIn.shown = true;
  signIn.page.location.replace(url);
  signIn.page.focus();
  return true;
}

/** Ends a sign-in in this browser, so a late approval is taken by nobody. Needs no computer. */
export async function cancelLinearSignIn({ sessionId }: { sessionId: string }): Promise<CtoGetLinearOAuthSessionResult> {
  const signIn = signIns.get(sessionId);
  // Too late: the computer is saving Linear's answer, or has saved it.
  if (signIn?.saving) return { status: "pending" };
  if (signIn?.result) return signIn.result;
  endSignIn(sessionId);
  return { status: "expired", error: "The Linear sign-in was cancelled." };
}

/**
 * Disconnects Linear on the computer of `pin`, and ends this browser's sign-ins
 * for the same project: a late approval must not connect it again. The computer
 * refuses those of other browsers and phones itself (`linearOAuthService.ts`).
 */
export async function disconnectLinear(commands: AdapterInfra["commands"], pin: OpenProjectBinding | null | undefined): Promise<LinearConnectionStatus> {
  assertComputerTakesChange(commands, DISCONNECT_ACTION, pin, "Disconnecting Linear");
  const status = await commands.call<LinearConnectionStatus>(DISCONNECT_ACTION, {}, { idempotent: false });
  const repository = accountRepoScopeKey(pin?.gitOriginUrl);
  for (const signIn of signIns.values()) {
    const isSameProject = signIn.pin?.key === pin?.key || sameRepositoryNow(accountRepoScopeKey(signIn.pin?.gitOriginUrl), repository);
    if (!isSameProject || signIn.saving || signIn.result) continue;
    signIn.result = { status: "expired", error: "Linear was disconnected, so this sign-in ended." };
    signIn.page.close();
  }
  return status;
}

/** Saves a personal API key on the computer of `pin`. The computer keeps it; nothing of it stays in this browser. */
export async function saveLinearKey(commands: AdapterInfra["commands"], { token }: { token: string }, pin: OpenProjectBinding | null | undefined): Promise<LinearConnectionStatus> {
  assertComputerTakesChange(commands, SAVE_KEY_ACTION, pin, "Saving a Linear key");
  return await commands.call<LinearConnectionStatus>(SAVE_KEY_ACTION, { token }, { idempotent: false });
}

/** Empty where Linear's answer can't come back: another address than DAEX Web's own (a local build). */
export function createLinearSignInMembers({ commands }: Pick<AdapterInfra, "commands">) {
  const origin = globalThis.location?.origin;
  if (!linearWebStateMark(origin) || typeof BroadcastChannel !== "function") return {};

  const save = async (sessionId: string, signIn: SignIn, code: string): Promise<void> => {
    const args: CtoCompleteLinearMobileOAuthArgs = { sessionId, code, state: signIn.state };
    // An answer that got lost is asked for again: the computer says what came of the same code.
    const connection = await commands.call<LinearConnectionStatus>("cto.completeLinearMobileOAuth", args, { idempotent: false });
    // A failed exchange can leave an earlier connection in place, with the reason in `message`.
    const problem = connection.message?.trim() || (connection.connected ? null : "Linear did not connect. Try again.");
    signIn.result = { status: problem ? "failed" : "completed", error: problem, connection };
  };

  return {
    startLinearOAuth: async (pin?: OpenProjectBinding | null): Promise<CtoStartLinearOAuthResult> => {
      assertComputerTakesChange(commands, START_ACTION, pin, "Linear sign-in");
      // In the click itself: Safari and phones block a tab that opens after an answer.
      const page = window.open("", "_blank");
      if (!page) throw markExpected(new Error(`Your browser blocked the Linear tab. Allow pop-ups for ${BRAND.NAME} Web, then try again.`), "user");
      try {
        page.opener = null;
        page.document.title = "Linear sign-in";
        page.document.body?.append("Opening Linear…");
        listen();
        const args: CtoStartLinearWebOAuthArgs = { returnOrigin: origin };
        const { sessionId, authorizeUrl } = await commands.call<CtoStartLinearMobileOAuthResult>(START_ACTION, args, { idempotent: false });
        const url = new URL(authorizeUrl);
        const state = url.searchParams.get("state");
        if (url.origin !== "https://linear.app" || !state) throw new Error("The computer gave no Linear sign-in link.");
        signIns.set(sessionId, { state, authUrl: authorizeUrl, pin, page, shown: false, code: null, saving: null, result: null });
        return { sessionId, authUrl: authorizeUrl, redirectUri: url.searchParams.get("redirect_uri") ?? "" };
      } catch (error) {
        page.close();
        throw error;
      }
    },
    getLinearOAuthSession: async ({ sessionId }: { sessionId: string }): Promise<CtoGetLinearOAuthSessionResult> => {
      const signIn = signIns.get(sessionId);
      if (!signIn) return { status: "expired", error: "This Linear sign-in ended. Start it again." };
      if (signIn.code && !signIn.result) {
        signIn.saving ??= save(sessionId, signIn, signIn.code).finally(() => {
          signIn.saving = null;
        });
        await signIn.saving;
      }
      return signIn.result ?? { status: "pending" };
    },
  };
}
