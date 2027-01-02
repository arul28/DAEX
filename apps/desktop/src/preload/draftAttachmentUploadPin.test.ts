import { afterEach, describe, expect, it, vi } from "vitest";
import { IPC } from "../shared/ipc";
import { mountPreloadBridge } from "./mountPreloadBridge.testHarness";

const REMOTE_PIN = {
  kind: "remote" as const,
  key: "remote:target-b:project-b",
  targetId: "target-b",
  runtimeName: "Remote B",
  transport: "paired" as const,
  projectId: "project-b",
  rootPath: "/remote/project-b",
  displayName: "Project B",
};

afterEach(() => {
  vi.resetModules();
  vi.doUnmock("electron");
});

describe("preload pinned remote attachment uploads", () => {
  it("forwards projectRootPath when saveTempAttachment streams bytes to a remote pin", async () => {
    const uploads: unknown[] = [];
    const invoke = vi.fn(async (channel: string, arg?: unknown) => {
      if (channel === IPC.remoteRuntimeAttachmentUploadCapability) {
        return { mode: "upload", maxBytes: 50 * 1024 * 1024 };
      }
      if (channel === IPC.remoteRuntimeUploadChatAttachment) {
        uploads.push(arg);
        return { path: "/remote/project-b/.daex/attachments/uploaded.png" };
      }
      throw new Error(`unexpected IPC: ${channel}`);
    });
    const { bridge } = await mountPreloadBridge(invoke);

    await expect(bridge.agentChat.saveTempAttachment({
      data: "iVBORw0KGgo=",
      filename: "shot.png",
    }, REMOTE_PIN)).resolves.toEqual({ path: "/remote/project-b/.daex/attachments/uploaded.png" });

    expect(uploads).toEqual([
      expect.objectContaining({
        id: "target-b",
        projectId: "project-b",
        projectRootPath: "/remote/project-b",
        filename: "shot.png",
      }),
    ]);
  });

  it("forwards projectRootPath when stageFileAttachment uploads a file to a remote pin", async () => {
    const uploads: unknown[] = [];
    const invoke = vi.fn(async (channel: string, arg?: unknown) => {
      if (channel === IPC.remoteRuntimeUploadChatAttachment) {
        uploads.push(arg);
        return { path: "/remote/project-b/.daex/attachments/dropped.png" };
      }
      throw new Error(`unexpected IPC: ${channel}`);
    });
    const { bridge } = await mountPreloadBridge(invoke);

    await expect(bridge.agentChat.stageFileAttachment({
      sourcePath: "/local/Downloads/dropped.png",
      filename: "dropped.png",
    }, REMOTE_PIN)).resolves.toEqual({ path: "/remote/project-b/.daex/attachments/dropped.png" });

    expect(uploads).toEqual([
      expect.objectContaining({
        id: "target-b",
        projectId: "project-b",
        projectRootPath: "/remote/project-b",
        sourcePath: "/local/Downloads/dropped.png",
        filename: "dropped.png",
      }),
    ]);
  });

  it("falls back to pinned chat.saveTempAttachment with projectRootPath in base64 mode", async () => {
    const actions: unknown[] = [];
    const invoke = vi.fn(async (channel: string, arg?: unknown) => {
      if (channel === IPC.remoteRuntimeAttachmentUploadCapability) {
        return { mode: "base64", maxBytes: 10 * 1024 * 1024 };
      }
      if (channel === IPC.remoteRuntimeGetConnectionSnapshot) {
        return { targets: [{ id: "target-b", state: "connected" }] };
      }
      if (channel === IPC.remoteRuntimeCallAction) {
        actions.push(arg);
        return { result: { path: "/remote/project-b/.daex/attachments/base64.png" } };
      }
      throw new Error(`unexpected IPC: ${channel}`);
    });
    const { bridge } = await mountPreloadBridge(invoke);

    await expect(bridge.agentChat.saveTempAttachment({
      data: "iVBORw0KGgo=",
      filename: "shot.png",
    }, REMOTE_PIN)).resolves.toEqual({ path: "/remote/project-b/.daex/attachments/base64.png" });

    expect(actions).toEqual([
      expect.objectContaining({
        id: "target-b",
        projectId: "project-b",
        projectRootPath: "/remote/project-b",
        request: expect.objectContaining({
          domain: "chat",
          action: "saveTempAttachment",
        }),
      }),
    ]);
  });
});
