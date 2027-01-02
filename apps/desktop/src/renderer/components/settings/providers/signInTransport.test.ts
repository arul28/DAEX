import { describe, expect, it, vi } from "vitest";
import { codedError, ACTION_NOT_CALLABLE_CODE, MACHINE_NEEDS_UPDATE_CODE } from "../../../../shared/codedError";
import { REMOTE_CONNECT_STOPPED_NOTICE } from "../../../../shared/runtimeErrors";
import { claudeLoginUrl, codexDeviceAuthPrompt, isCodexDeviceSettingsHintRelevant, isPreDispatchSignInError, isTransientSignInError, lastMeaningfulCliErrorLine, retryTransientSignInCall } from "./signInTransport";

describe("signInTransport", () => {
  it("waits for the end of a wrapped OAuth parameter before offering the link", () => {
    const start = "https://claude.ai/oauth/authorize?client_id=test&state=first";
    expect(claudeLoginUrl(start + "\r\n")).toBeNull();
    expect(claudeLoginUrl(start + "\r\nsecond\n")).toBeNull();
    expect(claudeLoginUrl(start + "\r\nsecond\nPaste code here: ")).toBe(start + "second");
    expect(claudeLoginUrl(start + "\n\n")).toBe(start);
    expect(claudeLoginUrl(start + "\nPaste code here: ")).toBe(start);
  });

  it("parses Codex device-auth URL and one-time code cleanly without partial output", () => {
    const wrapped = "1. Open this link:\r\n   \u001b[36mhttps://auth.openai.com/codex/\r\ndevice\u001b[0m\r\n";
    expect(codexDeviceAuthPrompt(wrapped)).toEqual({ url: null, code: null });
    const withCodePartial = wrapped + "\r\n2. Enter this code:\r\n   ABCD-12";
    expect(codexDeviceAuthPrompt(withCodePartial)).toEqual({
      url: "https://auth.openai.com/codex/device",
      code: null,
    });
    const full = withCodePartial + "345\r\nDevice codes are a common phishing target.\r\n";
    expect(codexDeviceAuthPrompt(full)).toEqual({
      url: "https://auth.openai.com/codex/device",
      code: "ABCD-12345",
    });
    expect(codexDeviceAuthPrompt("https://evil.example/codex/device\n\nWXYZ-9876\n")).toEqual({
      url: null,
      code: "WXYZ-9876",
    });
  });

  it("offers the ChatGPT device-code setting only when the Codex CLI reports a refusal", () => {
    const prompt = "Enter this one-time code\r\nABCD-12345\r\n\u001b[90mContinue only if you started this login in Codex.\u001b[0m\r\n";
    expect(lastMeaningfulCliErrorLine(prompt)).toBeNull();
    const line = lastMeaningfulCliErrorLine(`${prompt}Error logging in with device code: device code login is not enabled for this Codex server.\r\n`);
    expect(line).toContain("device code login is not enabled");
    expect(isCodexDeviceSettingsHintRelevant("cli-exit", line!)).toBe(true);
    // The endpoint's own name is in the CLI's network error.
    expect(isCodexDeviceSettingsHintRelevant("cli-exit", "Error logging in: error sending request for url (https://auth.openai.com/api/accounts/deviceauth/usercode)")).toBe(false);
    expect(isCodexDeviceSettingsHintRelevant("cli-exit", "Codex didn’t finish signing in. Restart to get a new link.")).toBe(false);
    expect(isCodexDeviceSettingsHintRelevant("host-error", "connect ECONNREFUSED: connection refused (403)")).toBe(false);
  });

  it("classifies transport/reconnect errors as transient and host refusals as permanent", () => {
    expect(isTransientSignInError(codedError("Host restarting", "host_unavailable"))).toBe(true);
    expect(isTransientSignInError(codedError("Offline", "not_connected"))).toBe(true);
    expect(isTransientSignInError(codedError("Socket dropped", "connection_lost_outcome_unknown"))).toBe(true);
    expect(isTransientSignInError(codedError("Relay offline", "relay_host_offline"))).toBe(true);
    expect(isTransientSignInError(new Error("The machine is not connected."))).toBe(true);
    expect(isTransientSignInError(new Error("The sign-in's status could not be read from that machine."))).toBe(true);
    expect(isTransientSignInError(new Error("IPC handler for ai.cliLoginStatus timed out after 30000ms"))).toBe(true);
    expect(isTransientSignInError(new Error("Can't reach windows — it may be asleep."))).toBe(true);

    // Pre-dispatch errors never executed on the host; outcome-unknown / timeout errors may have.
    expect(isPreDispatchSignInError(codedError("Host restarting", "host_unavailable"))).toBe(true);
    expect(isPreDispatchSignInError(codedError("Offline", "not_connected"))).toBe(true);
    expect(isPreDispatchSignInError(new Error("The machine is not connected."))).toBe(true);
    expect(isPreDispatchSignInError(codedError("Socket dropped", "connection_lost_outcome_unknown"))).toBe(false);
    expect(isPreDispatchSignInError(new Error("IPC handler for ai.cliLoginSubmitCode timed out after 30000ms"))).toBe(false);

    expect(isTransientSignInError(new Error("That sign-in is no longer running."))).toBe(false);
    expect(isTransientSignInError(new Error("OAuth error: invalid_grant"))).toBe(false);
    expect(isTransientSignInError(codedError("Unsupported", ACTION_NOT_CALLABLE_CODE))).toBe(false);
    expect(isTransientSignInError(codedError("Update DAEX", MACHINE_NEEDS_UPDATE_CODE))).toBe(false);
    expect(isTransientSignInError(codedError("Busy", "turn_in_flight"))).toBe(false);
    expect(isTransientSignInError(new Error(`Can't reach windows. ${REMOTE_CONNECT_STOPPED_NOTICE}`))).toBe(false);
    expect(isTransientSignInError(new Error("This DAEX host cannot manage provider accounts remotely yet."))).toBe(false);
    expect(isTransientSignInError(new Error("Unknown DAEX action: ai.cliLoginStatus"))).toBe(false);
  });

  it("retries pre-dispatch transport errors during code submit and never repeats outcome-unknown writes", async () => {
    const onRetry = vi.fn();
    let attempts = 0;
    const result = await retryTransientSignInCall(
      async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("The machine is not connected.");
        if (attempts === 2) throw codedError("Restarting", "host_unavailable");
        return "ok";
      },
      { waitsMs: [0, 0, 0], onRetry },
    );
    expect(result).toBe("ok");
    expect(attempts).toBe(3);
    expect(onRetry).toHaveBeenCalledTimes(2);

    let outcomeUnknownAttempts = 0;
    await expect(
      retryTransientSignInCall(
        async () => {
          outcomeUnknownAttempts += 1;
          throw codedError("Socket dropped", "connection_lost_outcome_unknown");
        },
        { waitsMs: [0, 0] },
      ),
    ).rejects.toThrow("Socket dropped");
    expect(outcomeUnknownAttempts).toBe(1);

    const permanentRetry = vi.fn();
    let permanentAttempts = 0;
    await expect(
      retryTransientSignInCall(
        async () => {
          permanentAttempts += 1;
          throw new Error("That sign-in is no longer running.");
        },
        { waitsMs: [0, 0], onRetry: permanentRetry },
      ),
    ).rejects.toThrow("no longer running");
    expect(permanentAttempts).toBe(1);
    expect(permanentRetry).not.toHaveBeenCalled();

    let cancelledAttempts = 0;
    await expect(
      retryTransientSignInCall(
        async () => {
          cancelledAttempts += 1;
          throw new Error("The machine is not connected.");
        },
        { waitsMs: [0, 0], isCancelled: () => true },
      ),
    ).rejects.toThrow("not connected");
    expect(cancelledAttempts).toBe(1);
  });

  it("resolves cross-OS target platforms for Settings Grok terminal launchers", async () => {
    const { buildTerminalLauncher, terminalLauncherPlatform } = await import("../harnesses/harnessLauncher");
    expect(terminalLauncherPlatform("windows", { isThisMachine: false })).toBe("win32");
    expect(terminalLauncherPlatform("linux", { isThisMachine: false })).toBe("linux");
    expect(terminalLauncherPlatform("mac", { isThisMachine: false })).toBe("darwin");
    expect(terminalLauncherPlatform("unknown", { isThisMachine: false, isCloudComputer: true })).toBe("linux");
    expect(terminalLauncherPlatform("windows", { isThisMachine: true })).toBeUndefined();

    const winLauncher = buildTerminalLauncher({
      presetId: "preset-grok-1",
      harness: "grok",
      model: "xai/grok-4-6",
      platform: terminalLauncherPlatform("windows", { isThisMachine: false }),
    });
    expect(winLauncher).toContain("ade harness env preset-grok-1 --shell pwsh --text");
    expect(winLauncher).toContain("grok -m $env:ADE_HARNESS_MODEL");

    const linuxLauncher = buildTerminalLauncher({
      presetId: "preset-grok-1",
      harness: "grok",
      model: "xai/grok-4-6",
      platform: terminalLauncherPlatform("linux", { isThisMachine: false }),
    });
    expect(linuxLauncher).toContain(`__ade_env="$(ade harness env preset-grok-1 --text)"`);
    expect(linuxLauncher).toContain(`grok -m "$ADE_HARNESS_MODEL"`);
  });
});
