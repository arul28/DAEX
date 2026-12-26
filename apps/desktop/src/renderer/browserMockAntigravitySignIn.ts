/**
 * Browser preview of the Antigravity sign-in states (Settings, Providers,
 * Antigravity). Fake data only: no real link, code or key.
 *
 * `?mockAntigravitySignIn=`
 *  - `wait`: Google's page is open and nobody answers.
 *  - `fail`: ends without an account after three seconds.
 *  - `running`: a sign-in started from a chat is under way when the page opens.
 *  - `signed-in`: a Google account is signed in.
 *  - `enterprise`: signed in with Gemini Enterprise, which this version no longer offers.
 *  - `license`: Gemini Enterprise waits for the license page.
 *  - `unreachable`: the status cannot be read.
 */
import type { AntigravityAuthMethod, AntigravitySignInState, AntigravitySignInStartArgs } from "../shared/types/config";

const MODE = typeof window === "undefined" ? null : new URLSearchParams(window.location.search).get("mockAntigravitySignIn");
const ALL: readonly AntigravityAuthMethod[] = ["oauth-personal", "oauth-business", "gemini-api-key", "agent-platform"];

export function applyBrowserMockAntigravitySignIn(ade: any): void {
  if (MODE === null) return;
  const recorded: AntigravityAuthMethod | null = MODE === "signed-in" ? "oauth-personal" : MODE === "enterprise" ? "oauth-business" : null;
  let state: AntigravitySignInState = {
    supportedMethods: MODE === "enterprise" ? ALL.filter((method) => method !== "oauth-business") : ALL,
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
    agentPlatform: { project: null, location: null },
  };
  const waiting = (method: AntigravityAuthMethod) => {
    state = {
      ...state,
      flowId: `mock-antigravity-${Date.now()}`,
      method,
      phase: "waiting",
      authorizationUrl: "https://accounts.example.com/o/oauth2/auth?mock=1",
      licensePickerUrl: MODE === "license" ? "http://localhost:43127/licenses" : null,
      acceptsCallbackUrl: method === "oauth-personal",
      message: null,
    };
  };
  if (MODE === "running") waiting("oauth-personal");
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
      waiting(args.method);
      const flow = state.flowId;
      if (MODE === "fail") {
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
      end("succeeded", "Signed in.");
      state = { ...state, recordedMethod: state.method, signedIn: true };
      return state;
    },
  };
}
