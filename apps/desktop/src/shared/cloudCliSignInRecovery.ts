import type { CloudLaunchRecord } from "../../../account-directory/src/cloud/contract";
import {
  cloudLaunchAgentBegan, cloudLaunchComputerGone, SERVER_LAUNCH_POLL_MS, SERVER_LAUNCH_SLOW_POLL_MS,
  setChatLaunchStage, type CloudChatLaunchSnapshot,
} from "./cloudLaunchCard";
import { normalizeGitRemoteIdentity } from "./crossMachineHandoff";
import { codedError } from "./codedError";
import { AdeExpectedError, carryExpected } from "./expectedError";
import { sameMachineKey } from "./machineAddress";
import type { ChatLaunchArgs, ChatLaunchSnapshot, OpenProjectBinding, RemoteOpenProjectBinding as RemoteBinding, ResumeCloudCliSignInArgs } from "./types";

/** The one-shot request was never sent. Any other failure may mean that the original prompt already ran. */
export const CLI_SIGN_IN_NOT_SUBMITTED = "cli_sign_in_not_submitted";

/** The checkout that holds the original launch. A renamed repository or a second checkout must prove it with the
 * launch's lane. Null when none or more than one does: recovery never guesses a project. */
export async function cloudCliRecoveryProject<T extends { projectId: string; gitOriginUrl?: string | null; exists?: boolean }>(
  projects: readonly T[],
  projectOrigin: string | null,
  deps: { sameRepository: (a: string | null, b: string | null) => boolean; hasLane: (project: T) => Promise<boolean> },
): Promise<T | null> {
  const origin = normalizeGitRemoteIdentity(projectOrigin);
  if (!origin) return null;
  const matches = projects.filter((project) => project.exists !== false
    && deps.sameRepository(normalizeGitRemoteIdentity(project.gitOriginUrl ?? null), origin));
  const only = matches.length === 1 ? matches[0]! : null;
  if (only && normalizeGitRemoteIdentity(only.gitOriginUrl ?? null) === origin) return only;
  const holds = await Promise.all(matches.map(deps.hasLane));
  const holders = matches.filter((_, index) => holds[index]);
  return holders.length === 1 ? holders[0]! : null;
}

export function failedBeforeCloudCli(snapshot: CloudChatLaunchSnapshot): boolean {
  return snapshot.kind === "cli" && snapshot.phase === "failed" && !snapshot.agentStarted && !snapshot.sessionId
    && Boolean(snapshot.cloud.instanceId) && !snapshot.cloud.computerGone && !snapshot.cloud.retryRefused;
}

/** The brain's timeout can beat its final stage report. Recheck that race
 * once. After a confirmed claim, follow the account until the CLI settles,
 * without waking the computer or replaying the request. */
export function createCloudCliFailureCheck(snapshot: CloudChatLaunchSnapshot, deps: {
  launch: Pick<ChatLaunchArgs, "provider" | "cli"> | null;
  current: () => boolean;
  read: () => Promise<CloudLaunchRecord | null>;
  sameRepository: (a: string | null, b: string | null) => boolean;
  lastUpdatedAt?: number;
  onClaim: (server: CloudLaunchRecord) => void;
  apply: (server: CloudLaunchRecord | null) => void | Promise<void>;
  onError: (error: unknown) => void;
}) {
  let pending: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let retried = false;
  let disposed = false;
  let claim: number | undefined;
  let claimedAt = 0;
  let lastUpdatedAt = deps.lastUpdatedAt ?? 0;
  const following = () => claim !== undefined && snapshot.phase === "running";
  const current = () => !disposed && deps.current() && (following() || failedBeforeCloudCli(snapshot));
  const schedule = (delay: number) => {
    if (timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (current() && !snapshot.cloud.retainedCliSignIn) void refresh();
    }, delay);
  };
  const retryOnce = () => {
    if (retried || following() || snapshot.cloud.retainedCliSignIn) return;
    retried = true;
    schedule(SERVER_LAUNCH_POLL_MS);
  };
  const read = async () => {
    const server = await deps.read();
    if (!current()) return;
    if (server) {
      const { cloud } = snapshot;
      if (server.launchId !== snapshot.launchId || server.kind !== "lane" || server.laneId !== snapshot.laneId
        || server.updatedAt < lastUpdatedAt
        || !deps.sameRepository(cloud.projectOrigin, normalizeGitRemoteIdentity(server.projectOrigin))
        || (server.sessionId && server.sessionId !== snapshot.launchId)
        || (server.state === "done" && server.sessionId !== snapshot.launchId)) return;
      const retained = server.retainedCliSignIn;
      // A Retry on another device can have no computer yet ("making").
      // It is a different attempt, never a transfer of the old sign-in.
      if (server.instanceId !== cloud.instanceId) {
        if (claim !== undefined || retained || server.cliSignInResumedAt != null || server.state === "draft"
          || (!server.instanceId && server.state !== "making" && server.state !== "failed" && server.state !== "cancelled")) return;
        await deps.apply(server);
        return;
      }
      if (server.machineKey && cloud.machineKey && !sameMachineKey(server.machineKey, cloud.machineKey)) return;
      if (claim !== undefined && server.cliSignInResumedAt !== claim
        && !(server.cliSignInResumedAt == null && (server.state === "done" || server.state === "cancelled"))) return;
      if (retained) {
        const provider = cloud.retainedCliSignIn?.provider ?? cloud.cliSignInProvider ?? deps.launch?.provider;
        const account = deps.launch?.cli?.instanceId ?? cloud.signIn?.providerInstanceId;
        if (server.state !== "failed" || !server.machineKey || server.sessionId || server.cliSignInResumedAt != null || cloudLaunchAgentBegan(server)
          || (provider && provider !== retained.provider) || (account && account !== retained.providerInstanceId)
          || (cloud.retainedCliSignIn && cloud.retainedCliSignIn.providerInstanceId !== retained.providerInstanceId)) return;
      }
      // "running" alone could still be the pre-timeout report. Only the
      // account's generation proves someone claimed this original CLI.
      if (server.state === "running" && server.cliSignInResumedAt != null) {
        if (claim !== undefined || !Number.isSafeInteger(server.cliSignInResumedAt)
          || server.cliSignInResumedAt <= 0 || cloudLaunchComputerGone(server)) return;
        claim = server.cliSignInResumedAt;
        claimedAt = Date.now();
        lastUpdatedAt = server.updatedAt;
        const provider = cloud.retainedCliSignIn?.provider ?? server.request?.cli?.provider ?? deps.launch?.provider;
        if (provider === "claude" || provider === "codex") cloud.cliSignInProvider = provider;
        delete cloud.retainedCliSignIn;
        delete cloud.signIn;
        delete cloud.endNote;
        delete cloud.checking;
        snapshot.phase = "running";
        snapshot.laneCreated = true;
        snapshot.error = null;
        snapshot.endedAt = null;
        setChatLaunchStage(snapshot, "agent", "running", new Date(claimedAt).toISOString(), { error: null });
        deps.onClaim(server);
        return;
      }
      if (server.state !== "failed" && server.state !== "done" && server.state !== "cancelled") {
        retryOnce();
        return;
      }
    }
    await deps.apply(server);
  };
  const refresh = (): Promise<void> => {
    if (!current()) return Promise.resolve();
    pending ??= read().catch((error: unknown) => {
      if (!current()) return;
      deps.onError(error);
      retryOnce();
    }).finally(() => {
      pending = undefined;
      if (following() && current()) schedule(Date.now() - claimedAt > 60_000 ? SERVER_LAUNCH_SLOW_POLL_MS : SERVER_LAUNCH_POLL_MS);
    });
    return pending;
  };
  return {
    snapshot, refresh,
    get following() { return !disposed && following(); },
    dispose: () => {
      disposed = true;
      if (timer) clearTimeout(timer);
    },
  };
}

/** Recovery reuses the original computer. Only the reached brain may claim the server's still-unstarted CLI. */
export async function resumeRetainedCloudCli(
  args: ResumeCloudCliSignInArgs,
  pin: OpenProjectBinding,
  snapshot: CloudChatLaunchSnapshot,
  deps: {
    current: () => boolean;
    read: () => Promise<CloudLaunchRecord | null>;
    sameRepository: (a: string | null, b: string | null) => boolean;
    targetFor: (machineKey: string) => Promise<string | null>;
    projectOn: (targetId: string, projectOrigin: string, projectId: string) => Promise<RemoteBinding | null>;
    dispatch: (args: ResumeCloudCliSignInArgs, binding: RemoteBinding) => Promise<ChatLaunchSnapshot>;
  },
): Promise<{ brain: ChatLaunchSnapshot; binding: RemoteBinding }> {
  const stale = () => new AdeExpectedError("This CLI launch changed. Open its lane again to check the sign-in.", "user");
  const { cloud } = snapshot;
  const prepare = async (): Promise<RemoteBinding> => {
    const retained = cloud.retainedCliSignIn;
    if (!deps.current() || !retained || !cloud.machineKey || cloud.computerGone || snapshot.kind !== "cli"
      || snapshot.phase !== "failed" || snapshot.agentStarted || snapshot.sessionId
      || snapshot.launchId !== args.launchId || snapshot.laneId !== args.laneId || cloud.instanceId !== args.instanceId
      || pin.kind !== "remote" || !deps.sameRepository(normalizeGitRemoteIdentity(pin.gitOriginUrl), cloud.projectOrigin)) throw stale();
    const server = await deps.read();
    if (!deps.current() || !server || server.kind !== "lane" || server.state !== "failed" || server.launchId !== args.launchId
      || server.laneId !== args.laneId || server.instanceId !== args.instanceId || server.sessionId || cloudLaunchComputerGone(server)
      || server.cliSignInResumedAt != null || cloudLaunchAgentBegan(server)
      || !sameMachineKey(server.machineKey, cloud.machineKey) || !deps.sameRepository(normalizeGitRemoteIdentity(server.projectOrigin), cloud.projectOrigin)
      || server.retainedCliSignIn?.provider !== retained.provider
      || server.retainedCliSignIn.providerInstanceId !== retained.providerInstanceId) throw stale();
    const targetId = await deps.targetFor(cloud.machineKey);
    if (!deps.current() || !targetId || targetId !== pin.targetId) throw stale();
    const binding = await deps.projectOn(targetId, cloud.projectOrigin, pin.projectId);
    if (!deps.current() || !binding || binding.targetId !== targetId || binding.projectId !== pin.projectId
      || !deps.sameRepository(normalizeGitRemoteIdentity(binding.gitOriginUrl), cloud.projectOrigin)) throw stale();
    return binding;
  };
  const binding = await prepare().catch((error: unknown) => {
    // Nothing was dispatched. After this point only the brain can say so.
    throw carryExpected(error, codedError(error instanceof Error ? error.message : String(error), CLI_SIGN_IN_NOT_SUBMITTED));
  });
  const brain = await deps.dispatch({ launchId: args.launchId, laneId: args.laneId, instanceId: args.instanceId }, binding);
  if (!deps.current() || brain?.launchId !== args.launchId || brain.laneId !== args.laneId || brain.kind !== "cli"
    || (brain.phase !== "running" && brain.phase !== "completed")
    || ((brain.phase === "completed" || brain.sessionId != null) && brain.sessionId !== args.launchId)) throw stale();
  return { brain, binding };
}
