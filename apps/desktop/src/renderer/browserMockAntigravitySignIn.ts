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
  const waiting = (method: AntigravityAuthMethod, transport?: "browser-loopback" | "paste") => {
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
    state = { ...state, phase, message, authorizationUrl: null, licensePickerUrl: null, acceptsCallbackUrl: false };
  };
  ade.ai = {
    ...ade.ai,
    antigravitySignInStatus: async () => {
      if (MODE === "unreachable") throw new Error("Studio Mac did not answer in time.");
      return state;
    },
    antigravitySignInStart: async (args: AntigravitySignInStartArgs) => {
      await new Promise((resolve) => { window.setTimeout(resolve, 700); });
      waiting(args.method, args.transport);
      const flow = state.flowId;
      if (MODE === "loopback-fail" && args.transport === "browser-loopback") {
        window.setTimeout(() => {
          if (state.flowId === flow) {
            end("failed", "Antigravity could not open the browser or receive the local callback. Start sign-in again using a pasted code.");
          }
        }, 2_000);
      } else if (MODE === "fail") {
        window.setTimeout(() => {
          if (state.flowId === flow) end("failed", "Google signed you in, but this account has no Antigravity access.");
        }, 3_000);
      }
      return state;
    },
    antigravitySignInCancel: async () => {
      end("cancelled", "The sign-in was stopped.");
      return state;
    },
    antigravitySignInComplete: async () => {
      const flow = state.flowId;
      state = { ...state, phase: "waiting", acceptsCallbackUrl: false, message: "Checking Antigravity access." };
      window.setTimeout(() => {
        if (state.flowId !== flow) return;
        state = { ...state, phase: "verifying", authorizationUrl: null, acceptsCallbackUrl: false, message: "Checking Antigravity access." };
        window.setTimeout(() => {
          if (state.flowId !== flow) return;
          end("succeeded", "Signed in.");
          state = { ...state, recordedMethod: state.method, signedIn: true, authUnknown: undefined };
        }, 700);
      }, 500);
      return state;
    },
  };
}
