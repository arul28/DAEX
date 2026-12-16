import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** An agent that keeps every session it opens, as agy does. */
function keepingAgent() {
  const saved: string[] = [];
  const state = { signedIn: true, hang: false, crash: false, opened: 0 };
  const request = async (method: string, params?: unknown): Promise<never> => {
    // Loaded per call: a "restart" reloads the modules, error classes included.
    const { AcpConnectionClosedError, AcpRequestTimeoutError, AcpRpcError } = await import("./acpConnection");
    const answer = (sessionId: string) => ({ sessionId, models: { availableModels: [] } }) as never;
    if (state.hang) throw new AcpRequestTimeoutError(method, 1);
    const sessionId = (params as { sessionId?: string }).sessionId;
    if (method === "session/resume") {
      if (state.crash) throw new AcpConnectionClosedError("antigravity exited (code 2, signal none)");
      if (sessionId && saved.includes(sessionId)) {
        if (!state.signedIn) throw new AcpRpcError(method, { code: -32000, message: "Authentication required" });
        return answer(sessionId);
      }
      throw new AcpRpcError(method, { code: -32603, message: `Failed to read session ${sessionId}` });
    }
    if (!state.signedIn) throw new AcpRpcError(method, { code: -32000, message: "Authentication required" });
    saved.push(`session-401-${state.opened++}`);
    return answer(saved.at(-1)!);
  };
  const readStartupTrace = () => ({ exitCode: state.crash ? 2 : null, exitSignal: null });
  return { saved, state, connection: { request, readStartupTrace } };
}

let home: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "ade-probe-session-"));
  vi.stubEnv("ADE_HOME", home);
  vi.resetModules();
});

afterEach(() => {
  vi.doUnmock("../../state/durableFile");
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

async function probe(agent: ReturnType<typeof keepingAgent>) {
  const { openAcpProbeSession } = await import("./acpProbeSession");
  return openAcpProbeSession({
    connection: agent.connection as never,
    dialect: { providerId: "antigravity", probeReusesSession: true },
    agentCapabilities: { sessionCapabilities: { resume: {} } },
    cwd: home,
    timeoutMs: 5_000,
  });
}

async function crashOnce(agent: ReturnType<typeof keepingAgent>) {
  agent.state.crash = true;
  await expect(probe(agent)).rejects.toThrow("exited");
  agent.state.crash = false;
}

describe("openAcpProbeSession", () => {
  it("leaves one saved session behind, across concurrent probes, a restart, a timeout and a sign-out", async () => {
    const agent = keepingAgent();
    const sessions = await Promise.all([probe(agent), probe(agent), probe(agent)]);
    vi.resetModules();
    agent.state.hang = true;
    await expect(probe(agent)).rejects.toMatchObject({ method: "session/resume" });
    agent.state.hang = false;
    agent.state.signedIn = false;
    await expect(probe(agent)).rejects.toMatchObject({ method: "session/new", code: -32000 });
    agent.state.signedIn = true;
    sessions.push(await probe(agent));

    expect(agent.state.opened).toBe(1);
    expect(new Set(sessions.map((session) => session?.sessionId))).toEqual(new Set(agent.saved));
  });

  it.each<[string, (agent: ReturnType<typeof keepingAgent>) => Promise<void>]>([
    ["the agent no longer has", async (agent) => {
      agent.saved.length = 0;
    }],
    ["takes the agent down", async (agent) => {
      await crashOnce(agent);
      vi.resetModules();
    }],
    ["takes a second probe down after it was replaced", async (agent) => {
      const { AcpConnectionClosedError } = await import("./acpConnection");
      let crashLate = () => {};
      let resuming = () => {};
      const onOldSession = new Promise<void>((resolve) => { resuming = resolve; });
      const late = probe({
        ...agent,
        connection: {
          request: () => new Promise<never>((_resolve, reject) => {
            crashLate = () => reject(new AcpConnectionClosedError("antigravity exited (code 2, signal none)"));
            resuming();
          }),
          readStartupTrace: () => ({ exitCode: 2, exitSignal: null }),
        },
      } as never);
      const lateFailure = expect(late).rejects.toThrow("exited");
      await onOldSession;
      await crashOnce(agent);
      await probe(agent);
      crashLate();
      await lateFailure;
    }],
    ["is gone while its saved id cannot be updated", async (agent) => {
      agent.saved.length = 0;
      vi.resetModules();
      vi.doMock("../../state/durableFile", () => ({
        writeFileAtomicAsync: () => Promise.reject(new Error("read-only")),
      }));
    }],
  ])("opens one replacement for a session that %s", async (name, breakSession) => {
    const agent = keepingAgent();
    await probe(agent);
    await breakSession(agent);
    const first = await probe(agent);
    // With nothing written, only this process can know the replacement.
    if (!name.includes("cannot be updated")) vi.resetModules();
    const second = await probe(agent);

    expect(agent.state.opened).toBe(2);
    expect(first?.sessionId).toBe("session-401-1");
    expect(second?.sessionId).toBe("session-401-1");
  });
});
