import { afterEach, expect, it, vi } from "vitest";
import { ANDROID_SDK_PERSON_ONLY_ACTIONS } from "../../../../desktop/src/shared/types/androidEmulator";
import { createAndroidRemoteCommandHandlers, type AndroidDeviceRemoteService } from "./androidRemoteCommands";
import { evaluateRemoteCommandPolicy } from "./syncRemoteCommandService";

afterEach(() => { vi.unstubAllEnvs(); });

it("requires a Cloud host, an authenticated controller and explicit licence consent for remote Android installs", async () => {
  const install = vi.fn(async () => ({ state: "running" }));
  const service = { getStatus: async () => ({}), installSdk: install, installSystemImage: install } as unknown as AndroidDeviceRemoteService;
  const commands = createAndroidRemoteCommandHandlers({ service });
  const invoke = commands.find(({ action }) => action === "android.invoke")!;
  const status = commands.find(({ action }) => action === "android.status")!;
  const args = { acceptedLicense: true, acceptedLicenseIds: ["android-sdk-license"], id: "image" };
  vi.stubEnv("ADE_CLOUD_INSTANCE_ID", "");
  expect(await status.handler({ laneId: "lane" })).toMatchObject({ canSetupSdkRemotely: false });
  for (const method of ANDROID_SDK_PERSON_ONLY_ACTIONS) {
    await expect(invoke.handler({ method, args, canSetupSdkRemotely: true, controller: true })).rejects.toThrow(/desktop app/);
  }
  vi.stubEnv("ADE_CLOUD_INSTANCE_ID", "a012345678");
  expect(await status.handler({ laneId: "lane" })).toMatchObject({ canSetupSdkRemotely: true });
  const policy = (peerDeviceType: string) => evaluateRemoteCommandPolicy({
    action: invoke.action, descriptor: { scope: "project", policy: invoke.policy },
    requestedProjectId: "project", hostProjectId: "project",
    peer: { pairingRecord: { peerDeviceType } as never },
  });
  expect(policy("desktop")?.code).toBe("forbidden_command");
  expect(policy("browser")).toBeNull();
  for (const method of ["startStream", "stopStream", "sendTouch"]) {
    await expect(invoke.handler({ method, args })).rejects.toThrow(/does not allow/);
  }
  for (const method of ["installSdk", "installSystemImage"]) {
    await expect(invoke.handler({ method, args: { acceptedLicenseIds: [] } })).rejects.toThrow(/acceptedLicense/);
    await expect(invoke.handler({ method, args: { ...args, acceptedLicense: "true" } })).rejects.toThrow(/acceptedLicense/);
    await expect(invoke.handler({ method, args: { acceptedLicense: true } })).rejects.toThrow(/acceptedLicenseIds/);
  }
  expect(install).not.toHaveBeenCalled();
  await invoke.handler({ method: "installSdk", args });
  expect(install).toHaveBeenCalledWith(expect.objectContaining({ acceptedLicenseIds: args.acceptedLicenseIds }));
});
