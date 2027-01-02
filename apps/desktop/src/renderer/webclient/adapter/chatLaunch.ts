import type {
  ChatLaunchArgs,
  ChatLaunchCompleteClientArgs,
  ChatLaunchEvent,
  ChatLaunchIdArgs,
  ResumeCloudCliSignInArgs,
  ChatLaunchQueueMessageArgs,
  ChatLaunchSnapshot,
} from "../../../shared/types";
import type { AdapterInfra, AdeNamespace } from "./types";
import { whenReconnected } from "./infra/reconnect";
import { assertWebRuntimePinRoutable, type RuntimePinArg } from "./runtimePinGuard";
import { BRAND } from "../../../shared/brand";

/**
 * `window.ade.chatLaunch` for the hosted web client: brain-owned new-lane
 * launches over the sync command channel (`chat.startLaunch` …
 * `chat.completeLaunchClient`, the same names as the brain's `chat` action
 * domain), with live updates from the pushed `chat_launch_event` envelope.
 */
export function createChatLaunchNamespace(infra: AdapterInfra): AdeNamespace<"chatLaunch"> {
  const { client, commands, events } = infra;
  // A read carries a fallback; a mutation has none — its fallback could never
  // be resolved — so the two shapes stay disjoint at the wrapper too.
  const mutation = { idempotent: false } as const;

  function guardPin(operation: string, pin: RuntimePinArg): void {
    assertWebRuntimePinRoutable(`chatLaunch.${operation}`, pin, infra);
  }

  function call<T>(action: string, args: unknown, idempotent: boolean, authoritative = false): Promise<T> {
    const unavailable = () => {
      throw new Error(`New-lane launch action '${action}' is unavailable on the connected ${BRAND.NAME} host.`);
    };
    return idempotent
      ? commands.call<T>(action, asRecord(args), { fallback: unavailable, authoritative })
      : commands.call<T>(action, asRecord(args), mutation);
  }

  return {
    start: async (args: ChatLaunchArgs, pin?: RuntimePinArg) => {
      guardPin("start", pin);
      // A new DAEX Cloud computer is the account server's (`cloudChatLaunches.ts` takes these before they come here);
      // `chat.startLaunch` ignores `cloud` and would make the lane on this machine instead.
      if (args.cloud) throw new Error(`${BRAND.NAME} can't start a ${BRAND.CLOUD_NAME} lane through this computer.`);
      // A write: never served from the read cache, and an older host that
      // lacks the action rejects (the composer then falls back to its own
      // create-lane chain) instead of resolving a fallback.
      return await call<ChatLaunchSnapshot>("chat.startLaunch", args, false);
    },
    get: async (args: ChatLaunchIdArgs, pin?: RuntimePinArg) => {
      guardPin("get", pin);
      // An earlier answer is no answer while the computer is away: its launch would look stopped.
      return await call<ChatLaunchSnapshot | null>("chat.getLaunch", args, true, true);
    },
    list: async (pin?: RuntimePinArg) => {
      guardPin("list", pin);
      return await commands.call<ChatLaunchSnapshot[]>("chat.listLaunches", {}, { fallback: [], idempotent: true });
    },
    cancel: async (args: ChatLaunchIdArgs, pin?: RuntimePinArg) => {
      guardPin("cancel", pin);
      return await call<ChatLaunchSnapshot | null>("chat.cancelLaunch", args, false);
    },
    resumeCloudCliSignIn: async (args: ResumeCloudCliSignInArgs, pin: RuntimePinArg) => {
      if (pin?.kind !== "remote") throw new Error("Reconnect the original Cloud project.");
      guardPin("resumeCloudCliSignIn", pin);
      return await call<ChatLaunchSnapshot>("chat.resumeCloudCliSignIn", args, false);
    },
    retry: async (args: ChatLaunchIdArgs, pin?: RuntimePinArg) => {
      guardPin("retry", pin);
      return await call<ChatLaunchSnapshot | null>("chat.retryLaunch", args, false);
    },
    startNow: async (args: ChatLaunchIdArgs, pin?: RuntimePinArg) => {
      guardPin("startNow", pin);
      return await call<ChatLaunchSnapshot | null>("chat.startLaunchNow", args, false);
    },
    queueMessage: async (args: ChatLaunchQueueMessageArgs, pin?: RuntimePinArg) => {
      guardPin("queueMessage", pin);
      return await call<ChatLaunchSnapshot>("chat.queueLaunchMessage", args, false);
    },
    completeClient: async (args: ChatLaunchCompleteClientArgs, pin?: RuntimePinArg) => {
      guardPin("completeClient", pin);
      return await call<ChatLaunchSnapshot | null>("chat.completeLaunchClient", args, false);
    },
    onEvent: (listener: (event: ChatLaunchEvent) => void, pin?: RuntimePinArg, onResync?: () => void) => {
      guardPin("onEvent", pin);
      const removeEvents = events.on("chatLaunchEvent", listener);
      if (!onResync) return removeEvents;
      // Events pushed while the socket was down are gone; a reconnect is a resync.
      const removeReconnect = whenReconnected(client, onResync);
      return () => {
        removeReconnect();
        removeEvents();
      };
    },
  };
}

function asRecord(args: unknown): Record<string, unknown> {
  return args && typeof args === "object" ? { ...(args as Record<string, unknown>) } : {};
}
