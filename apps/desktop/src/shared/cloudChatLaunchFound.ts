import type { AgentChatFileRef, ChatLaunchArgs } from "./types";
import type { CloudLaunchRecord } from "../../../account-directory/src/cloud/contract";
import { createChatLaunchSnapshot } from "./chatLaunch";
import { newCloudLaunchState, type CloudChatLaunchSnapshot } from "./cloudLaunchCard";
import { normalizeGitRemoteIdentity } from "./crossMachineHandoff";

/** A found launch starts here, so it is never older than a copy a window kept. */
const FOUND_SEQUENCE = 1_000;

/** A launch from the server's record alone: after a reload, or one another device started. */
export function foundLaunchSnapshot(server: CloudLaunchRecord): CloudChatLaunchSnapshot | null {
  const { request, laneId } = server;
  const projectOrigin = normalizeGitRemoteIdentity(server.projectOrigin);
  if (!request || !laneId || !projectOrigin) return null;
  const app = (request.launch && typeof request.launch === "object" ? request.launch : {}) as Partial<ChatLaunchArgs>;
  const kind = server.kind === "chat" ? "chat" : request.cli || app.kind === "cli" ? "cli" : "lane";
  const facts = request.chat ?? request.cli;
  const prompt = facts?.prompt ?? app.prompt ?? "";
  const attachments: AgentChatFileRef[] = [
    ...(app.chat?.message?.attachments ?? app.attachments ?? []),
    ...(facts?.attachments ?? []).map((file) => ({ type: "file" as const, path: file.name })),
  ];
  const snapshot = createChatLaunchSnapshot({
    launch: {
      ...app,
      kind,
      mode: app.mode ?? "foreground",
      launchId: server.launchId,
      prompt,
      ...(request.cli ? { provider: request.cli.provider } : {}),
      modelId: facts?.modelId ?? app.modelId ?? null,
      attachments,
      ...(kind === "chat" && request.chat
        ? {
          chat: {
            create: app.chat?.create ?? {
              provider: request.chat.provider,
              model: request.chat.modelId,
              modelId: request.chat.modelId,
              ...(request.chat.effort ? { reasoningEffort: request.chat.effort } : {}),
              ...(request.chat.fast ? { fastMode: true } : {}),
            } as NonNullable<ChatLaunchArgs["chat"]>["create"],
            message: { ...app.chat?.message, text: prompt, attachments },
          },
        }
        : {}),
    },
    laneId,
    laneName: server.laneName ?? request.lane.name,
    includeCloud: true,
    includeFetch: true,
    includeEnvironment: true,
    nowIso: new Date(server.createdAt).toISOString(),
  });
  return {
    ...snapshot,
    sequence: FOUND_SEQUENCE,
    cloud: newCloudLaunchState({
      sizeId: server.sizeId ?? request.sizeId,
      // One its setup moved it up to comes with its reason (`takeCloudLaunchSize`).
      ...(server.shapeId && !server.autoSizeShape ? { shapeId: server.shapeId } : {}),
      sizeChoice: request.sizeChoice, os: server.os,
    }, projectOrigin),
  };
}
