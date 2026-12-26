import type { CtoGetLinearOAuthSessionResult, CtoStartLinearOAuthResult } from "../../../shared/types";
import type { OpenCodeOAuthStartResult } from "../../../shared/types/config";
import type { RemoteRuntimeActionRequest, RemoteRuntimeActionResult } from "../../../shared/types/remoteRuntime";
import { isRecord } from "../../../shared/guards";
import { createSignInCallbackBridge, type SignInMachine } from "./signInCallbackBridge";

/**
 * The runtime actions of a browser sign-in that can come back to a localhost
 * address, when they go to another computer. A window calls the same actions
 * for every computer; for another one, this computer takes the callback
 * (`signInCallbackBridge.ts`), and the window gets a link that works here.
 */

type Request = Pick<RemoteRuntimeActionRequest, "domain" | "action" | "args" | "arg">;
type Kind = {
  /** Sign-ins of one family take the same callback ports. */
  family: string;
  service: string | null;
  linkOf(result: unknown): string | null;
  idOf(targetId: string, result: unknown): string;
  cancel(result: unknown): Request;
};

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
const argOf = (request: Request, name: string): string => text(isRecord(request.args) ? request.args[name] : undefined);

export const LINEAR_SIGN_IN_FAMILY = "linear";

const linear: Kind = {
  family: LINEAR_SIGN_IN_FAMILY,
  service: "Linear",
  linkOf: (result) => (result as CtoStartLinearOAuthResult).authUrl,
  idOf: (_targetId, result) => (result as CtoStartLinearOAuthResult).sessionId,
  cancel: (result) => ({
    domain: "linear_oauth", action: "cancelSession", args: { sessionId: (result as CtoStartLinearOAuthResult).sessionId },
  }),
};

/** One open sign-in for each provider on a computer, so the provider names it. */
const openCodeId = (targetId: string, providerId: string): string => `${targetId}\0opencode\0${providerId}`;
const openCode = (providerId: string): Kind => ({
  family: `opencode:${providerId}`,
  service: null,
  linkOf: (result) => (result as OpenCodeOAuthStartResult).url || null,
  idOf: (targetId) => openCodeId(targetId, providerId),
  cancel: () => ({ domain: "ai", action: "opencodeOAuthCancel", args: { providerId } }),
});

/** The sign-in this action starts, or null. */
function startedBy(request: Request): Kind | null {
  switch (`${request.domain}.${request.action}`) {
    // The person's own, and the agent install: one kind of session, which one action cancels.
    case "linear_oauth.startSession":
    case "linear_agent.startInstall":
      return linear;
    case "ai.opencodeOAuthStart":
      return openCode(argOf(request, "providerId"));
    default:
      return null;
  }
}

export function createRemoteSignIns(deps: Parameters<typeof createSignInCallbackBridge>[0] & {
  /** Ends a sign-in that this app runs itself, before one of this family needs the port. */
  endOwn?: (family: string) => Promise<void>;
}) {
  const bridge = createSignInCallbackBridge(deps);

  return {
    /** Sends one runtime action to another computer. The actions of a sign-in also open and close its callback here. */
    async callAction(
      machine: SignInMachine,
      request: RemoteRuntimeActionRequest,
      send: (request: RemoteRuntimeActionRequest) => Promise<RemoteRuntimeActionResult>,
    ): Promise<RemoteRuntimeActionResult> {
      const kind = startedBy(request);
      if (kind) {
        await deps.endOwn?.(kind.family);
        return await bridge.start({
          machine,
          family: kind.family,
          service: kind.service,
          start: () => send(request),
          linkOf: ({ result }) => kind.linkOf(result),
          idOf: ({ result }) => kind.idOf(machine.targetId, result),
          cancel: ({ result }) => send(kind.cancel(result)),
        });
      }
      switch (`${request.domain}.${request.action}`) {
        // Closed here first: also when the computer is too old to cancel, no late
        // approval reaches it. A callback already on its way gets its answer.
        case "linear_oauth.cancelSession":
          void bridge.end(argOf(request, "sessionId"));
          return await send(request);
        case "ai.opencodeOAuthCancel":
          void bridge.end(openCodeId(machine.targetId, argOf(request, "providerId")));
          return await send(request);
        case "linear_oauth.getSession":
        case "linear_agent.getInstallSession": {
          const answer = await send(request);
          // Ended there without a callback from here.
          if ((answer.result as CtoGetLinearOAuthSessionResult | null)?.status !== "pending") {
            void bridge.end(text(request.arg) || argOf(request, "sessionId"));
          }
          return answer;
        }
        default:
          return await send(request);
      }
    },
    /** A sign-in on this computer needs the callback port that one for another computer may still hold here. */
    async makeRoomFor(request: Request): Promise<void> {
      const kind = startedBy(request);
      if (!kind) return;
      await bridge.cancelWhere(({ family }) => family === kind.family);
      await deps.endOwn?.(kind.family);
    },
    cancelWhere: bridge.cancelWhere,
  };
}
