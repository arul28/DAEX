/**
 * Where Linear's sign-in for DAEX Web ends: `/linear-return#code=…&state=…`,
 * from the webhook relay (`shared/linearWebSignIn.ts`).
 *
 * This page saves nothing and reaches no server. It hands the answer to this
 * browser's DAEX Web tabs, and only the tab that started the sign-in with that
 * `state` takes it (`adapter/linearSignIn.ts`). An answer nobody here asked for
 * (another person's link, a tab that was reloaded) ends on this page.
 *
 * A channel, not `window.opener`: Linear's own page can cut the tie between the
 * two tabs, and a person can approve in another tab than the one DAEX opened.
 */
import type { LinearReturnChannelName, LinearReturnMessage } from "./messages";

const CHANNEL: LinearReturnChannelName = "daex-linear-sign-in";
/** A phone stops the tab that waits, so the answer is said again until it is taken. */
const REPEAT_MS = 1_000;
const WAITING_TEXT_AFTER = 3;
/** The computer's own limit for a sign-in is five minutes. */
const GIVE_UP_AFTER = 300;

const answer = new URLSearchParams(window.location.hash.slice(1));
// Before anything else: the code leaves the address bar and this tab's history.
window.history.replaceState(null, "", window.location.pathname);

function say(title: string, detail: string): void {
  document.querySelector("h1")!.textContent = title;
  document.querySelector(".sub")!.textContent = detail;
}

const START_AGAIN = "If you closed or reloaded that tab, start the sign-in again.";

const state = answer.get("state");
const code = answer.get("code");
const error = answer.get("error");
if (!state || !(code || error)) {
  say("Nothing to finish here", "Start the Linear sign-in in DAEX.");
} else {
  const channel = new BroadcastChannel(CHANNEL);
  const message: LinearReturnMessage = {
    type: "answer",
    state,
    code: error ? null : code,
    error: error === "access_denied"
      ? "The sign-in was refused in Linear. Nothing changed."
      : error ? answer.get("error_description") || error : null,
  };
  let sent = 0;
  const send = () => {
    channel.postMessage(message);
    sent += 1;
    if (sent === WAITING_TEXT_AFTER) say("Go back to DAEX", `The sign-in finishes in the DAEX tab where you started it. ${START_AGAIN}`);
    if (sent < GIVE_UP_AFTER) return;
    stop();
    say("This sign-in ended", "Start the Linear sign-in again in DAEX.");
  };
  const timer = window.setInterval(send, REPEAT_MS);
  const stop = () => {
    window.clearInterval(timer);
    channel.close();
  };
  channel.onmessage = (event: MessageEvent<LinearReturnMessage>) => {
    if (event.data.type !== "taken" || event.data.state !== state) return;
    stop();
    say("Go back to DAEX", "You can close this tab.");
    window.close();
  };
  send();
}
