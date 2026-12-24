import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeConnection, noteCallMuted, startConnectionLoops, type VoiceConnection } from "./voiceCallConnection";

/** One level per 80 ms tick: about a second of quiet speech, then a short pause. */
const quietSpeech = (tick: number) => (tick % 16 < 12 ? 0.012 : 0.001);
const silence = () => 0.001;

function startCall(options: { level?: (tick: number) => number; muted?: boolean; followed?: boolean; limitMs?: number } = {}) {
  let tick = 0;
  const level = options.level ?? silence;
  const micAnalyser = {
    getFloatTimeDomainData: (buffer: Float32Array) => {
      buffer.fill(level(tick));
      tick += 1;
    },
  };
  const geminiSync = vi.fn(async (): Promise<unknown> => ({
    status: "live",
    working: Boolean(options.followed),
    followingCallTurn: Boolean(options.followed),
    handoffs: 0,
    pendingInputs: [],
    error: null,
  }));
  const geminiStop = vi.fn(async (_args: { endReason?: string; error?: string | null }) => {});
  const sendInput = vi.fn(async () => true);
  const now = Date.now();
  const connection = {
    callId: "call",
    api: { codex: { geminiSync, geminiStop }, onEvent: () => () => {} },
    sessionId: "session",
    machine: "local",
    laneId: null,
    pin: { kind: "local", key: "local", rootPath: "/project", displayName: "Project" },
    engine: "daex",
    fallbackFrom: null,
    token: "token",
    startedAt: now,
    limitMs: options.limitMs,
    wentLive: false,
    media: {
      kind: "daex",
      handle: {
        stream: { getAudioTracks: () => [] },
        micAnalyser,
        getSpeakerAnalyser: () => null,
        isMuted: () => Boolean(options.muted),
        sendInput,
        getUsage: () => ({}),
        close: async () => {},
      },
      interactionId: "interaction",
      authToken: "auth",
      source: "byo",
    },
    nextTranscriptSeq: 1,
    pendingTranscript: [],
    ackedOutboundSeq: 0,
    pendingUserSpokeText: null,
    pendingUserSpokeSeq: 0,
    pendingModelSpoke: false,
    pendingModelSpokeSeq: 0,
    lookupCount: 0,
    handoffCount: 0,
    soundCues: false,
    lastActivityAt: now,
    followingCallTurn: false,
    activity: null,
    captions: [],
    working: false,
    closed: false,
  } as unknown as VoiceConnection;
  startConnectionLoops(connection);
  return { connection, geminiSync, sendInput, endReason: () => geminiStop.mock.calls[0]?.[0].endReason };
}

describe("when a call ends by itself", () => {
  let connection: VoiceConnection | null = null;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("window", globalThis);
    vi.stubGlobal("document", { visibilityState: "visible", addEventListener: () => {}, removeEventListener: () => {} });
  });
  afterEach(() => {
    if (connection) closeConnection(connection, false);
    connection = null;
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it.each([
    ["silence", {}],
    ["a fan running", { level: () => 0.02 }],
    ["a muted microphone with nothing running", { muted: true }],
  ])("ends after 30 seconds of %s", async (_name, options) => {
    const call = startCall(options);
    connection = call.connection;
    await vi.advanceTimersByTimeAsync(29_000);
    expect(connection.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(call.endReason()).toBe("idle_timeout");
  });

  it.each([
    ["the person speaks quietly", { level: quietSpeech }],
    ["an agent works on the answer", { followed: true }],
    ["an agent works on the answer while muted", { muted: true, followed: true }],
  ])("goes on for minutes while %s, up to the 10 minute limit", async (_name, options) => {
    const call = startCall(options);
    connection = call.connection;
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    expect(connection.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(call.endReason()).toBe("ceiling_timeout");
  });

  it("gives the voice its full 30 seconds after a long lookup", async () => {
    const call = startCall();
    connection = call.connection;
    connection.runningLookups = 1;
    // The lookup holds back the sync, which must not read as a lost computer.
    call.geminiSync.mockImplementationOnce(() => new Promise((resolve) => {
      setTimeout(() => resolve({ status: "live", working: false, followingCallTurn: false, handoffs: 0, pendingInputs: [], error: null }), 90_000);
    }));
    await vi.advanceTimersByTimeAsync(90_000);
    connection.runningLookups = 0;
    await vi.advanceTimersByTimeAsync(29_000);
    expect(connection.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(call.endReason()).toBe("idle_timeout");
  });

  it("leaves the last-minute warning and the end to a brain that owns the limit, and ends the call when it does not", async () => {
    const older = startCall({ level: quietSpeech });
    await vi.advanceTimersByTimeAsync(600_100);
    expect(older.sendInput).toHaveBeenCalledTimes(1);
    expect(older.endReason()).toBe("ceiling_timeout");

    const call = startCall({ level: quietSpeech, limitMs: 600_000 });
    connection = call.connection;
    await vi.advanceTimersByTimeAsync(602_000);
    expect(call.sendInput).not.toHaveBeenCalled();
    expect(connection.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(call.endReason()).toBe("ceiling_timeout");
  });

  it("gives a muted call a fresh 30 seconds when unmuted during the countdown", async () => {
    let muted = true;
    const call = startCall({ muted: true });
    connection = call.connection;
    if (connection.media?.kind === "daex") {
      connection.media.handle.isMuted = () => muted;
    }
    await vi.advanceTimersByTimeAsync(25_000);
    expect(connection.closed).toBe(false);
    muted = false;
    noteCallMuted(connection, false);
    await vi.advanceTimersByTimeAsync(28_000);
    expect(connection.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(call.endReason()).toBe("idle_timeout");
  });

  it("ends with a reason once the chat's computer is gone longer than the brain waits", async () => {
    const call = startCall({ level: quietSpeech });
    connection = call.connection;
    call.geminiSync.mockRejectedValue(new Error("the window was closed"));
    await vi.advanceTimersByTimeAsync(22_000);
    expect(call.endReason()).toBe("error");
  });
});
