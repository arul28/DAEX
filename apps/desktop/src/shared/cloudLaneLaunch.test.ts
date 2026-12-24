import { describe, expect, it } from "vitest";
import { CLOUD_LAUNCH_MAX_ARGS_BYTES } from "../../../account-directory/src/cloud/contract";
import {
  cloudLaunchAppArgs,
  readCloudLaunchFileIntents,
  readCloudLaunchUploadedFiles,
} from "./cloudLaneLaunch";
import type { ChatLaunchArgs } from "./types/chatLaunch";

type AppLaunch = Omit<ChatLaunchArgs, "cloud" | "priorStages">;

const LOCAL_FILE = { path: "/Users/me/secret-notes.md", type: "file" as const };
const LINK = { path: "shot.png", type: "image-url" as const, url: "https://example.com/shot.png" };

function chatLaunch(overrides: Partial<AppLaunch> = {}, displayText?: string): AppLaunch {
  return {
    kind: "chat",
    mode: "foreground",
    launchId: "launch-1",
    prompt: "Fix the private bug in billing",
    attachments: [LOCAL_FILE, LINK],
    laneConfig: { mode: "new" },
    chat: {
      create: { provider: "claude", model: "opus" } as NonNullable<AppLaunch["chat"]>["create"],
      message: { text: "Fix the private bug in billing", displayText, attachments: [LOCAL_FILE, LINK] },
    },
    ...overrides,
  };
}

/** The app args the account server keeps for a launch (`CloudServerLaunchRequest.launch`). */
describe("cloudLaunchAppArgs", () => {
  it("keeps the prompt and this computer's files off the server, and fits the server's size cap", () => {
    const args = cloudLaunchAppArgs(chatLaunch());
    expect(args).not.toBeNull();
    const text = JSON.stringify(args);
    // The prompt travels as the launch's message, never in the saved app args.
    expect(text).not.toContain("private bug");
    // A path on this computer means nothing on the cloud computer and stays here; a link goes.
    expect(text).not.toContain(LOCAL_FILE.path);
    expect((args as { attachments: unknown[] }).attachments).toEqual([LINK]);
    expect((args as { chat: { message: { attachments: unknown[] } } }).chat.message.attachments).toEqual([LINK]);
    // A new lane on a cloud computer always starts there.
    expect((args as { laneConfig: { mode: string; start: { on: string } } }).laneConfig).toMatchObject({ mode: "new", start: { on: "remote" } });

    // A display text over the cap is dropped, and the rest still goes.
    const long = "x".repeat(CLOUD_LAUNCH_MAX_ARGS_BYTES);
    const trimmed = cloudLaunchAppArgs(chatLaunch({ displayPrompt: long }, long));
    expect(trimmed).not.toBeNull();
    expect(new TextEncoder().encode(JSON.stringify(trimmed)).length).toBeLessThanOrEqual(CLOUD_LAUNCH_MAX_ARGS_BYTES);
    expect((trimmed as { chat: { message: { displayText: unknown } } }).chat.message.displayText).toBeNull();

    // Still over the cap without it: nothing, so the server never refuses the launch for its size.
    expect(cloudLaunchAppArgs(chatLaunch({ title: long }))).toBeNull();
  });

  it("carries folded pasted prompt intents without leaking local paths", () => {
    const pasted = { path: "/Users/me/.daex/attachments/pasted-1797702080649.txt", type: "file" as const, intent: "user_prompt" as const };
    const args = cloudLaunchAppArgs(chatLaunch({
      attachments: [LOCAL_FILE, pasted, LINK],
      chat: {
        create: { provider: "claude", model: "opus" } as NonNullable<AppLaunch["chat"]>["create"],
        message: { text: "/swarm [File #2: pasted-1797702080649.txt]", attachments: [LOCAL_FILE, pasted, LINK] },
      },
    }));
    expect(args).not.toBeNull();
    const serialized = JSON.stringify(args);
    expect(serialized).not.toContain(LOCAL_FILE.path);
    expect(serialized).not.toContain(pasted.path);
    expect(readCloudLaunchFileIntents(args)).toEqual([null, "user_prompt"]);

    // Ordinary launches without folded pastes omit `cloudFileIntents` entirely.
    expect(readCloudLaunchFileIntents(cloudLaunchAppArgs(chatLaunch()))).toEqual([]);
  });

  it("carries uploaded file descriptors with cross-platform basenames for CLI cloud launches", () => {
    const cliLaunch: AppLaunch = {
      kind: "cli",
      mode: "foreground",
      launchId: "launch-cli-1",
      provider: "claude",
      prompt: "Inspect [File #1: notes.txt]",
      attachments: [
        { path: "C:\\Users\\me\\docs\\notes.txt", type: "file", intent: "user_prompt" },
        LINK,
      ],
      laneConfig: { mode: "new" },
    };
    const uploaded = [
      {
        fileId: "f0-launch-c",
        name: "C:\\Users\\me\\docs\\notes.txt",
        contentType: "text/plain",
        sizeBytes: 42,
        intent: "user_prompt" as const,
      },
    ];
    const args = cloudLaunchAppArgs(cliLaunch, uploaded);
    expect(args).not.toBeNull();
    const serialized = JSON.stringify(args);
    expect(serialized).not.toContain("C:\\\\Users");
    expect((args as { attachments: unknown[] }).attachments).toEqual([LINK]);
    expect(readCloudLaunchFileIntents(args)).toEqual(["user_prompt"]);
    expect(readCloudLaunchUploadedFiles(args)).toEqual([
      {
        fileId: "f0-launch-c",
        name: "notes.txt",
        contentType: "text/plain",
        sizeBytes: 42,
        intent: "user_prompt",
      },
    ]);
  });
});
