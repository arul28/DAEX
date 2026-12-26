import { describe, expect, it } from "vitest";
import { IPC } from "../../../shared/ipc";
import {
  ipcChannelRedactionMap,
  redactIpcArgsForChannel,
  redactIpcResultForChannel,
  shouldRedactIpcKey,
} from "./ipcChannelRedaction";

describe("ipc channel redaction", () => {
  it("keeps live dictation audio and interim words out of IPC traces", () => {
    const audio = new Int16Array([1123, 4234]).buffer;
    expect(redactIpcArgsForChannel(IPC.transcriptionPreview, [audio])).toEqual(["[redacted]"]);
    expect(redactIpcResultForChannel(IPC.transcriptionPreview, {
      raw: "personal speech", cleaned: "Personal speech.",
    })).toEqual({ raw: "[redacted]", cleaned: "[redacted]" });
  });

  // ADE never reads, stores, or logs a provider credential. When Pi asks for an
  // API key, the user's answer to that prompt IS the credential, and it travels
  // over this channel as an ordinary string — nothing downstream can tell it
  // apart from a device code. Dropping the channel from the map leaks it into
  // any verbose IPC trace, and no other test fails.
  it("redacts a Pi sign-in answer, which may be a raw API key", () => {
    expect(ipcChannelRedactionMap[IPC.aiPiLoginSubmit]?.has("value")).toBe(true);

    const [redacted] = redactIpcArgsForChannel(IPC.aiPiLoginSubmit, [
      { providerId: "anthropic", requestId: "req-1", value: "sk-ant-not-a-real-key" },
    ]) as Array<Record<string, unknown>>;

    expect(redacted.value).toBe("[redacted]");
    expect(JSON.stringify(redacted)).not.toContain("sk-ant-not-a-real-key");
    // Non-secret fields must survive or the trace stops being useful.
    expect(redacted).toMatchObject({ providerId: "anthropic", requestId: "req-1" });
  });

  // A link handed to a browser is not a secret by name, so the generic
  // field-name guard leaves `url` alone. A link a user opens is often the
  // sensitive one though: a presigned URL, or an OAuth callback still carrying
  // its `code`.
  it("redacts the URL handed to a chosen browser", () => {
    const url = "https://example.test/callback?code=not-a-real-code";

    const [redacted] = redactIpcArgsForChannel(IPC.appOpenInBrowser, [
      { url, browserId: "chrome" },
    ]) as Array<Record<string, unknown>>;

    expect(redacted.url).toBe("[redacted]");
    expect(JSON.stringify(redacted)).not.toContain("not-a-real-code");
    // The browser id is a catalog name, not user content, so the trace still
    // says where the link went.
    expect(redacted.browserId).toBe("chrome");
  });

  // A provider key travels as a bare `key` field, which the generic
  // field-name guard does not treat as a secret. These map entries are the
  // only thing redacting it, so this test is the gate.
  it("redacts the raw provider credential on every key-store channel", () => {
    for (const channel of [
      IPC.aiStoreApiKey,
      IPC.aiSetOpencodeProviderKey,
      IPC.voiceSaveByoKey,
    ]) {
      const [redacted] = redactIpcArgsForChannel(channel, [
        { provider: "openai", providerId: "openai", key: "sk-proj-not-a-real-key" },
      ]) as Array<Record<string, unknown>>;
      expect(redacted.key).toBe("[redacted]");
      expect(JSON.stringify(redacted)).not.toContain("sk-proj-not-a-real-key");
      expect(redacted.provider).toBe("openai");
    }
    const mintResult = redactIpcResultForChannel(IPC.voiceMintSession, {
      ok: true,
      interactionId: "int-1",
      authToken: "auth_tokens/secret-token-value",
      source: "daex",
    }) as Record<string, unknown>;
    expect(mintResult.authToken).toBe("[redacted]");
    expect(JSON.stringify(mintResult)).not.toContain("secret-token-value");

    const [sdpReq] = redactIpcArgsForChannel(IPC.voiceExchangeWebRtcSdp, [
      { interactionId: "int-1", authToken: "auth_tokens/sdp-secret", offerSdp: "v=0\r\na=ice-pwd:secretpwd" },
    ]) as Array<Record<string, unknown>>;
    expect(sdpReq.authToken).toBe("[redacted]");
    expect(sdpReq.offerSdp).toBe("[redacted]");
    expect(JSON.stringify(sdpReq)).not.toMatch(/sdp-secret|secretpwd/);
    expect(sdpReq.interactionId).toBe("int-1");
  });

  // A phone's or a computer's name is text the person typed, sent as a plain
  // string the generic guard does not catch, so the map is the only gate.
  it.each([
    { channel: IPC.accountRenameMachine, id: "machineKey" },
    { channel: IPC.attentionRenameDevice, id: "deviceId" },
  ])("redacts the name and id a rename carries on $channel", ({ channel, id }) => {
    const [redacted] = redactIpcArgsForChannel(channel, [
      { accountOwnerId: "owner-1", [id]: "id-not-for-logs", customName: "Not for logs" },
    ]) as Array<Record<string, unknown>>;
    expect(JSON.stringify(redacted)).not.toMatch(/not-for-logs|Not for logs/);
    expect(redacted.accountOwnerId).toBe("owner-1");
  });

  // A saved secret's value, or a `.env` import's entries, travel inside
  // `passwords.call`'s `args` under ordinary words (`value`, `entries`) the
  // generic field-name guard would not catch, so the map is the only gate.
  it("redacts what a Passwords & Secrets call carries", () => {
    const calls = [
      { action: "saveSecret", args: { name: "STRIPE_KEY", value: "sk_live_not_a_real_secret", projectScope: null } },
      { action: "importSecrets", args: { projectScope: null, entries: [{ name: "STRIPE_KEY", value: "sk_live_not_a_real_secret" }] } },
    ];
    for (const call of calls) {
      const [redacted] = redactIpcArgsForChannel(IPC.passwordsCall, [call]) as Array<Record<string, unknown>>;
      expect(redacted.action).toBe(call.action);
      expect(JSON.stringify(redacted)).not.toContain("sk_live_not_a_real_secret");
    }
  });

  // The API key is a bare string under `arg`, so the map is the only gate.
  it("redacts the credential of a project connection made with no computer on", () => {
    const [redacted] = redactIpcArgsForChannel(IPC.adeCloudProjectConnection, [
      { projectId: "ap_1", domain: "linear_credentials", action: "setToken", arg: "lin_api_not_real", args: { apiToken: "jira_not_real" } },
    ]) as Array<Record<string, unknown>>;
    expect(redacted).toMatchObject({ projectId: "ap_1", action: "setToken" });
    expect(JSON.stringify(redacted)).not.toContain("not_real");
  });

  /**
   * The generic guard covers families of names and a few exact ones. A bare
   * `key` is NOT one of them: it is the ordinary word for a lookup key
   * (`projectSetRecentPinned { key, pinned }`), and blanking it made traces
   * that exist to explain those calls say nothing. The credential case is
   * covered above, by the two channels that actually carry one.
   */
  it("redacts secret-shaped field names without blanking a bare lookup key", () => {
    expect(shouldRedactIpcKey("apiKey")).toBe(true);
    expect(shouldRedactIpcKey("API_KEY")).toBe(true);
    expect(shouldRedactIpcKey("accessToken")).toBe(true);
    expect(shouldRedactIpcKey("refresh_token")).toBe(true);
    expect(shouldRedactIpcKey("clientSecret")).toBe(true);
    expect(shouldRedactIpcKey("pairingPin")).toBe(true);
    expect(shouldRedactIpcKey("key")).toBe(false);
    expect(shouldRedactIpcKey("Key")).toBe(false);
    expect(shouldRedactIpcKey("keyboardShortcut")).toBe(false);
    expect(shouldRedactIpcKey(undefined)).toBe(false);
  });

  it("leaves channels with no declared secrets untouched", () => {
    const args = [{ anything: "kept" }];
    expect(redactIpcArgsForChannel("some/unmapped/channel", args)).toBe(args);
  });

  it("does not descend into non-object arguments", () => {
    expect(redactIpcArgsForChannel(IPC.terminalWrite, ["raw", 7, null])).toEqual(["raw", 7, null]);
  });

  it("redacts passwordsReveal and syncGetPin results and credential channel args (ST-001, ST-003)", () => {
    const revealed = redactIpcResultForChannel(IPC.passwordsReveal, { value: "super-secret-password" }) as Record<string, unknown>;
    expect(revealed.value).toBe("[redacted]");
    expect(JSON.stringify(revealed)).not.toContain("super-secret-password");

    const pinResult = redactIpcResultForChannel(IPC.syncGetPin, { pin: "948271" }) as Record<string, unknown>;
    expect(pinResult.pin).toBe("[redacted]");
    expect(JSON.stringify(pinResult)).not.toContain("948271");
    expect(shouldRedactIpcKey("pin")).toBe(true);

    const [savedKey] = redactIpcArgsForChannel(IPC.cloudSignInSaveKey, [{ id: "openai", key: "sk-secret" }]) as Array<Record<string, unknown>>;
    expect(savedKey.key).toBe("[redacted]");
    expect(savedKey.id).toBe("openai");

    const [oauthCode] = redactIpcArgsForChannel(IPC.cloudSignInClaudeCode, [{ code: "oauth-code-xyz" }]) as Array<Record<string, unknown>>;
    expect(oauthCode.code).toBe("[redacted]");

    const [mcpSecret] = redactIpcArgsForChannel(IPC.mcpRegistrySetSecret, [{ server: "linear", value: "lin_api_secret" }]) as Array<Record<string, unknown>>;
    expect(mcpSecret.value).toBe("[redacted]");
    expect(mcpSecret.server).toBe("linear");

    const setPinArgs = redactIpcArgsForChannel(IPC.syncSetPin, ["948271"]);
    expect(setPinArgs).toEqual(["[redacted]"]);

    // DAEX Voice IPC args & results redact prompts, SDP, transcripts, tokens, and frames.
    const [mintArgs] = redactIpcArgsForChannel(IPC.voiceMintSession, [{
      systemInstruction: "private chat history",
      voice: "Fola",
    }]) as Array<Record<string, unknown>>;
    expect(mintArgs.systemInstruction).toBe("[redacted]");
    expect(mintArgs.voice).toBe("Fola");

    const sdpResult = redactIpcResultForChannel(IPC.voiceExchangeWebRtcSdp, {
      status: 200,
      body: "{\"answer_sdp\":\"v=0 secret\"}",
    }) as Record<string, unknown>;
    expect(sdpResult.body).toBe("[redacted]");

    const [syncArgs] = redactIpcArgsForChannel(IPC.agentChatGeminiVoiceSync, [{
      sessionId: "s1",
      transcriptLines: [{ role: "user", text: "spoken secret" }],
      userSpokeText: "spoken secret",
    }]) as Array<Record<string, unknown>>;
    expect(syncArgs.transcriptLines).toBe("[redacted]");
    expect(syncArgs.userSpokeText).toBe("[redacted]");

    const toolResult = redactIpcResultForChannel(IPC.agentChatGeminiVoiceTool, {
      ok: true,
      result: { content: "file text" },
      videoFrame: { mimeType: "image/jpeg", dataBase64: "AAAA", surfaceLabel: "Browser" },
    }) as Record<string, unknown>;
    expect(toolResult.result).toBe("[redacted]");
    expect(toolResult.videoFrame).toBe("[redacted]");
  });
});
