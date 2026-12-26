/**
 * Browser preview of how connecting from the chat card goes. Fake data only.
 * Raise the card with `?mockCard=connect-linear` (or `-github`, `-jira`,
 * `-appstore`).
 *
 * `?mockConnect=`
 *  - `wait`: the person never approves in the browser, or never types the code.
 *  - `denied`: the provider refuses the sign-in after three seconds.
 *  - `refused`: the sign-in or key does not work, so the card stays with the reason.
 *  - `slow`: the check after the sign-in, or of the key, takes eight seconds.
 */
const MODE = typeof window === "undefined" ? null : new URLSearchParams(window.location.search).get("mockConnect");

export function applyBrowserMockConnectCard(ade: any): void {
  if (MODE === null) return;
  const later = (ms: number) => new Promise<void>((resolve) => { window.setTimeout(resolve, ms); });
  let startedAt = 0;
  const over = () => MODE === "denied" && Date.now() - startedAt > 3_000;
  const approved = () => (MODE === "slow" || MODE === "refused") && Date.now() - startedAt > 2_000;
  const { cto, github, agentChat } = ade;
  const startLinear = cto.startLinearOAuth;
  cto.startLinearOAuth = async (...args: unknown[]) => {
    await later(700);
    startedAt = Date.now();
    return startLinear(...args);
  };
  cto.getLinearOAuthSession = async () => (over()
    ? { status: "failed", error: "Linear says the request was denied." }
    : { status: approved() ? "completed" : "pending" });
  const startDevice = github.startAppUserDeviceAuth;
  github.startAppUserDeviceAuth = async (...args: unknown[]) => {
    await later(700);
    startedAt = Date.now();
    return { ...(await startDevice(...args)), userCode: "4F2A-9C1D", intervalSec: 1 };
  };
  github.pollAppUserDeviceAuth = async () => ({ status: over() ? "denied" : approved() ? "authorized" : "pending", intervalSec: null, message: null });
  agentChat.respondToInput = async () => {
    await later(MODE === "slow" ? 8_000 : 900);
    if (MODE === "refused") throw new Error("The key was refused. Check that you copied all of it, then try again.");
  };
}
