import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** An agent that keeps every session it opens, as agy does. */
function keepingAgent() {
  const saved: string[] = [];
  const state = { signedIn: true, hang: false, crash: false };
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
    saved.push(`session-401-${saved.length}`);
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

describe("openAcpProbeSession", () => {
  it("leaves one saved session behind, across concurrent probes and a restart", async () => {
    const agent = keepingAgent();
    const opened = await Promise.all([probe(agent), probe(agent), probe(agent)]);
    vi.resetModules();
    opened.push(await probe(agent));

    expect(agent.saved).toHaveLength(1);
    expect(new Set(opened.map((session) => session?.sessionId))).toEqual(new Set(agent.saved));
  });

  it("replaces a session the agent no longer has, once", async () => {
    const agent = keepingAgent();
    await probe(agent);
    agent.saved.length = 0;

    await probe(agent);
    vi.resetModules();
    await probe(agent);

    expect(agent.saved).toHaveLength(1);
  });

  it("gives up a session that takes the agent down, for one new session", async () => {
    const agent = keepingAgent();
    await probe(agent);
    agent.state.crash = true;
    await expect(probe(agent)).rejects.toThrow("exited");
    agent.state.crash = false;
    vi.resetModules();

    await probe(agent);
    await probe(agent);

    expect(agent.saved).toHaveLength(2);
  });

  it("keeps the replacement when a second probe crashes late on the old session", async () => {
    const agent = keepingAgent();
    await probe(agent);
    const { AcpConnectionClosedError } = await import("./acpConnection");
    let crashLate = () => {};
    const slow = {
      ...agent,
      connection: {
        request: () => new Promise<never>((_resolve, reject) => {
          crashLate = () => reject(new AcpConnectionClosedError("antigravity exited (code 2, signal none)"));
        }),
        readStartupTrace: () => ({ exitCode: 2, exitSignal: null }),
      },
    };
    const late = probe(slow);
    const lateFailure = expect(late).rejects.toThrow("exited");
    agent.state.crash = true;
    await expect(probe(agent)).rejects.toThrow("exited");
    agent.state.crash = false;
    await probe(agent);
    crashLate();
    await lateFailure;
    vi.resetModules();
    await probe(agent);

    expect(agent.saved).toHaveLength(2);
  });

  it("opens one replacement when the saved id cannot be updated", async () => {
    const agent = keepingAgent();
    const file = path.join(home, "acp-probe-sessions.json");
    const stale = JSON.stringify({ antigravity: "gone" });
    fs.writeFileSync(file, stale);
    vi.doMock("../../state/durableFile", () => ({
      writeFileAtomicAsync: () => Promise.reject(new Error("read-only")),
    }));
    try {
      await probe(agent);
      await probe(agent);
    } finally {
      vi.doUnmock("../../state/durableFile");
    }

    expect(fs.readFileSync(file, "utf8")).toBe(stale);
    expect(agent.saved).toHaveLength(1);
  });

  it("reports signed out without opening or forgetting a session", async () => {
    const agent = keepingAgent();
    await probe(agent);
    agent.state.signedIn = false;
    await expect(probe(agent)).rejects.toMatchObject({ method: "session/new", code: -32000 });
    agent.state.signedIn = true;
    await probe(agent);

    expect(agent.saved).toHaveLength(1);
  });

  it("does not open another session when the saved one times out", async () => {
    const agent = keepingAgent();
    await probe(agent);
    agent.state.hang = true;

    await expect(probe(agent)).rejects.toMatchObject({ method: "session/resume" });
  });
});
