/**
 * Browser preview of the Antigravity sign-in states (Settings, Providers,
 * Antigravity). Fake data only: no real link, code or key.
 *
 * `?mockAntigravitySignIn=`
 *  - `wait`: Google's page is open and nobody answers (loopback on local Desktop, paste elsewhere).
 *  - `loopback-fail`: local loopback fails after 2 s so the paste-code fallback can be tested.
 *  - `fail`: ends without an account after three seconds.
 *  - `running`: a sign-in started from a chat is under way when the page opens.
 *  - `signed-in`: a Google account is signed in.
 *  - `unknown`: OS keyring unreadable (`authUnknown: true`).
 *  - `enterprise`: signed in with Gemini Enterprise, which this version no longer offers.
 *  - `license`: Gemini Enterprise waits for the license page.
 *  - `unreachable`: the status cannot be read.
 */
import type { AntigravityAuthMethod, AntigravitySignInState, AntigravitySignInStartArgs } from "../shared/types/config";

const MODE = typeof window === "undefined" ? null : new URLSearchParams(window.location.search).get("mockAntigravitySignIn");
const ALL: readonly AntigravityAuthMethod[] = ["oauth-personal", "gemini-api-key", "agent-platform"];

export function applyBrowserMockAntigravitySignIn(ade: any): void {
  if (MODE === null) return;
  const recorded: AntigravityAuthMethod | null = MODE === "signed-in" ? "oauth-personal" : MODE === "enterprise" ? "oauth-business" : null;
  let state: AntigravitySignInState = {
    supportedMethods: ALL,
    flowId: null,
    method: null,
    phase: "idle",
    authorizationUrl: null,
    licensePickerUrl: null,
    acceptsCallbackUrl: false,
    message: null,
    expiresAt: null,
    recordedMethod: recorded,
    signedIn: recorded !== null,
    ...(MODE === "unknown" ? { authUnknown: true } : {}),
    agentPlatform: { project: null, location: null },
  };
  let gen = 0;
  const timers = new Set<number>();
  const clearTimers = () => {
    for (const id of timers) window.clearTimeout(id);
    timers.clear();
  };
  const schedule = (delayMs: number, expectedGen: number, fn: () => void) => {
    const id = window.setTimeout(() => {
      timers.delete(id);
      if (gen !== expectedGen) return;
      fn();
    }, delayMs);
    timers.add(id);
  };
  const waiting = (method: AntigravityAuthMethod, transport?: "browser-loopback" | "paste") => {
    gen += 1;
    clearTimers();
    const resolvedTransport = method === "oauth-personal"
      ? (transport === "browser-loopback" ? "browser-loopback" : "paste")
      : undefined;
    const isLoopback = resolvedTransport === "browser-loopback";
    state = {
      ...state,
      ...(resolvedTransport ? { transport: resolvedTransport } : { transport: undefined }),
      flowId: `mock-antigravity-${Date.now()}`,
      method,
      phase: "waiting",
      authorizationUrl: isLoopback ? null : "https://accounts.example.com/o/oauth2/auth?mock=1",
      licensePickerUrl: MODE === "license" ? "http://localhost:43127/licenses" : null,
      acceptsCallbackUrl: method === "oauth-personal" && !isLoopback,
      message: isLoopback ? "Finish Google sign-in in the browser on this computer." : null,
    };
  };
  if (MODE === "running") waiting("oauth-personal", "paste");
  const end = (phase: AntigravitySignInState["phase"], message: string | null) => {
    gen += 1;
    clearTimers();
    state = { ...state, phase, message, authorizationUrl: null, licensePickerUrl: null, acceptsCallbackUrl: false };
  };
  ade.ai = {
    ...ade.ai,
    antigravitySignInStatus: async () => {
      if (MODE === "unreachable") throw new Error("Studio Mac did not answer in time.");
      return state;
    },
    antigravitySignInStart: async (args: AntigravitySignInStartArgs) => {
      const startGen = ++gen;
      clearTimers();
      await new Promise((resolve) => { window.setTimeout(resolve, 700); });
      if (gen !== startGen) return state;
      waiting(args.method, args.transport);
      const flow = state.flowId;
      const activeGen = gen;
      if (MODE === "loopback-fail" && args.transport === "browser-loopback") {
        schedule(2_000, activeGen, () => {
          if (state.flowId === flow) {
            end("failed", "Antigravity could not open the browser or receive the local callback. Start sign-in again using a pasted code.");
          }
        });
      } else if (MODE === "fail") {
        schedule(3_000, activeGen, () => {
          if (state.flowId === flow) end("failed", "Google signed you in, but this account has no Antigravity access.");
        });
      }
      return state;
    },
    antigravitySignInCancel: async () => {
      end("cancelled", "The sign-in was stopped.");
      return state;
    },
    antigravitySignInComplete: async () => {
      const flow = state.flowId;
      const completeGen = ++gen;
      clearTimers();
      state = { ...state, phase: "waiting", acceptsCallbackUrl: false, message: "Checking Antigravity access." };
      schedule(500, completeGen, () => {
        if (state.flowId !== flow) return;
        state = { ...state, phase: "verifying", authorizationUrl: null, acceptsCallbackUrl: false, message: "Checking Antigravity access." };
        schedule(700, completeGen, () => {
          if (state.flowId !== flow) return;
          end("succeeded", "Signed in.");
          state = { ...state, recordedMethod: state.method, signedIn: true, authUnknown: undefined };
        });
      });
      return state;
    },
  };
}
