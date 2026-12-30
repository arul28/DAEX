import type { CloudLaunchRecord } from "../../../account-directory/src/cloud/contract";
import { cloudLaunchComputerGone, type CloudChatLaunchSnapshot } from "./cloudLaunchCard";
import { normalizeGitRemoteIdentity } from "./crossMachineHandoff";
import { AdeExpectedError } from "./expectedError";
import { sameMachineKey } from "./machineAddress";
import type { ChatLaunchSnapshot, OpenProjectBinding, RemoteOpenProjectBinding as RemoteBinding, ResumeCloudCliSignInArgs } from "./types";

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
    projectOn: (targetId: string, projectOrigin: string) => Promise<RemoteBinding | null>;
    dispatch: (args: ResumeCloudCliSignInArgs, binding: RemoteBinding) => Promise<ChatLaunchSnapshot>;
  },
): Promise<{ brain: ChatLaunchSnapshot; binding: RemoteBinding }> {
  const stale = () => new AdeExpectedError("This CLI launch changed. Open its lane again to check the sign-in.", "user");
  const { cloud } = snapshot;
  const retained = cloud.retainedCliSignIn;
  if (!deps.current() || !retained || !cloud.machineKey || cloud.computerGone || snapshot.kind !== "cli"
    || snapshot.phase !== "failed" || snapshot.agentStarted || snapshot.sessionId
    || snapshot.launchId !== args.launchId || snapshot.laneId !== args.laneId || cloud.instanceId !== args.instanceId
    || pin.kind !== "remote" || !deps.sameRepository(normalizeGitRemoteIdentity(pin.gitOriginUrl), cloud.projectOrigin)) throw stale();
  const server = await deps.read();
  if (!deps.current() || !server || server.kind !== "lane" || server.state !== "failed" || server.launchId !== args.launchId
    || server.laneId !== args.laneId || server.instanceId !== args.instanceId || server.sessionId || cloudLaunchComputerGone(server)
    || !sameMachineKey(server.machineKey, cloud.machineKey) || !deps.sameRepository(normalizeGitRemoteIdentity(server.projectOrigin), cloud.projectOrigin)
    || server.retainedCliSignIn?.provider !== retained.provider
    || server.retainedCliSignIn.providerInstanceId !== retained.providerInstanceId) throw stale();
  const targetId = await deps.targetFor(cloud.machineKey);
  if (!deps.current() || !targetId || targetId !== pin.targetId) throw stale();
  const binding = await deps.projectOn(targetId, cloud.projectOrigin);
  if (!deps.current() || !binding || binding.targetId !== targetId || binding.projectId !== pin.projectId
    || !deps.sameRepository(normalizeGitRemoteIdentity(binding.gitOriginUrl), cloud.projectOrigin)) throw stale();
  const brain = await deps.dispatch({ launchId: args.launchId, laneId: args.laneId, instanceId: args.instanceId }, binding);
  if (!deps.current() || brain?.launchId !== args.launchId || brain.laneId !== args.laneId || brain.kind !== "cli"
    || (brain.phase !== "running" && brain.phase !== "completed")
    || ((brain.phase === "completed" || brain.sessionId != null) && brain.sessionId !== args.launchId)) throw stale();
  return { brain, binding };
}
