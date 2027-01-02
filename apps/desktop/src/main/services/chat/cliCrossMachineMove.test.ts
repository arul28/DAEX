import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import type { AgentChatCrossMachineForkTransport } from "../../../shared/types/chat";
import {
  packageCliConversation,
  placeCliConversation,
} from "./cliCrossMachineMove";

const THREAD = "019a1234-5678-7abc-8def-0123456789ab";
const SOURCE_CWD = "/machines/source/lane";
const TARGET_CWD = "/machines/destination/lane";
const DAY = new Date(2026, 11, 29);
const ROLLOUT_NAME = `rollout-2026-12-29T10-00-00-${THREAD}.jsonl`;

/** A Codex rollout: a session header, a turn context, then one line per turn. */
function rollout(cwd: string, turns: string[]): string {
  const lines = [
    JSON.stringify({ type: "session_meta", payload: { id: THREAD, cwd, timestamp: "2026-12-29T10:00:00Z" } }),
    JSON.stringify({ type: "turn_context", payload: { cwd, model: "gpt-test" } }),
    ...turns.map((text) => JSON.stringify({ type: "response_item", payload: { text } })),
  ];
  return `${lines.join("\n")}\n`;
}

/** The moved capsule as the destination receives it (only the fields placement reads). */
function movedCapsule(content: string): AgentChatCrossMachineForkTransport {
  return {
    provider: "codex",
    nativeSessionId: THREAD,
    kind: "codex-rollout",
    mainFile: {
      name: ROLLOUT_NAME,
      contentBase64Gzip: zlib.gzipSync(Buffer.from(content, "utf8")).toString("base64"),
      uncompressedBytes: Buffer.byteLength(content, "utf8"),
    },
  };
}

function gunzipCapsule(conversation: AgentChatCrossMachineForkTransport): string {
  return zlib.gunzipSync(Buffer.from(conversation.mainFile.contentBase64Gzip, "base64")).toString("utf8");
}

describe("cliCrossMachineMove: Codex rollout placement keeps local history", () => {
  let tmpRoot: string;
  let codexHome: string;
  let localDir: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-cli-move-"));
    codexHome = path.join(tmpRoot, "codex-home");
    localDir = path.join(codexHome, "sessions", "2026", "12", "29");
    fs.mkdirSync(localDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  function writeLocal(content: string | Buffer, name = ROLLOUT_NAME): string {
    const filePath = path.join(localDir, name);
    fs.writeFileSync(filePath, content);
    return filePath;
  }

  function place(conversation: AgentChatCrossMachineForkTransport, content: string) {
    return placeCliConversation({
      conversation,
      mainContent: Buffer.from(content, "utf8"),
      sideFiles: [],
      targetCwd: TARGET_CWD,
      configHome: codexHome,
      now: DAY,
    });
  }

  it("writes a thread that is new here under today's folder with the destination cwd", async () => {
    const moved = rollout(SOURCE_CWD, ["first"]);
    const placed = await place(movedCapsule(moved), moved);

    expect(placed.conversationId).toBe(THREAD);
    expect(placed.targetPath).toBe(path.join(localDir, ROLLOUT_NAME));
    const written = fs.readFileSync(placed.targetPath, "utf8");
    expect(written).toBe(rollout(TARGET_CWD, ["first"]));
  });

  it("replaces an older local copy that is a prefix of the moved one (the normal move back)", async () => {
    const existing = writeLocal(rollout(TARGET_CWD, ["first"]));
    const moved = rollout(SOURCE_CWD, ["first", "second"]);

    const placed = await place(movedCapsule(moved), moved);

    expect(placed.targetPath).toBe(existing);
    expect(fs.readFileSync(existing, "utf8")).toBe(rollout(TARGET_CWD, ["first", "second"]));
  });

  it("keeps a newer local copy that already holds every moved line", async () => {
    const local = rollout(TARGET_CWD, ["first", "second", "third"]);
    const existing = writeLocal(local);
    const moved = rollout(SOURCE_CWD, ["first", "second"]);

    const placed = await place(movedCapsule(moved), moved);

    expect(placed.targetPath).toBe(existing);
    expect(fs.readFileSync(existing, "utf8")).toBe(local);
  });

  it("keeps an identical local copy untouched, even when it ran in another folder", async () => {
    const local = rollout("/elsewhere/old-lane", ["first", "second"]);
    const existing = writeLocal(local);
    const moved = rollout(SOURCE_CWD, ["first", "second"]);

    const placed = await place(movedCapsule(moved), moved);

    expect(placed.targetPath).toBe(existing);
    expect(fs.readFileSync(existing, "utf8")).toBe(local);
  });

  it("refuses to overwrite a local copy that diverged from the moved one", async () => {
    const local = rollout(TARGET_CWD, ["first", "local-only turn"]);
    const existing = writeLocal(local);
    const moved = rollout(SOURCE_CWD, ["first", "moved turn"]);

    await expect(place(movedCapsule(moved), moved)).rejects.toThrow(/turns here that the moved copy doesn't have/);
    expect(fs.readFileSync(existing, "utf8")).toBe(local);
    expect(fs.readdirSync(localDir)).toEqual([ROLLOUT_NAME]);
  });

  it("never writes beside a compressed local copy", async () => {
    const compressedName = `rollout-2026-12-29T10-00-00-${THREAD}.jsonl.zst`;
    const existing = writeLocal(Buffer.from("zstd-bytes"), compressedName);
    const moved = rollout(SOURCE_CWD, ["first"]);

    await expect(place(movedCapsule(moved), moved)).rejects.toThrow(/stored compressed/);
    expect(fs.readFileSync(existing)).toEqual(Buffer.from("zstd-bytes"));
    expect(fs.readdirSync(localDir)).toEqual([compressedName]);
  });
});

describe("cliCrossMachineMove: packaging a Codex conversation", () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-cli-pack-"));
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  const baseArgs = {
    provider: "codex",
    conversationId: THREAD,
    laneWorktreePath: SOURCE_CWD,
    configHome: null,
    findClaudeTranscript: () => null,
    collectClaudeSideFiles: () => async () => undefined,
  };

  it("packs an uncompressed rollout, byte for byte", async () => {
    const content = rollout(SOURCE_CWD, ["first", "second"]);
    const rolloutPath = path.join(tmpRoot, ROLLOUT_NAME);
    fs.writeFileSync(rolloutPath, content);

    const packed = await packageCliConversation({ ...baseArgs, findCodexRollout: () => rolloutPath });

    expect(packed.conversation).not.toBeNull();
    expect(packed.conversation?.kind).toBe("codex-rollout");
    expect(packed.conversation?.mainFile.name).toBe(ROLLOUT_NAME);
    expect(gunzipCapsule(packed.conversation!)).toBe(content);
  });

  it("refuses a compressed rollout so the CLI starts fresh with a brief", async () => {
    const packed = await packageCliConversation({ ...baseArgs, findCodexRollout: () => `${ROLLOUT_NAME}.zst` });

    expect(packed.conversation).toBeNull();
    expect(packed).toMatchObject({ conversation: null, reason: expect.stringMatching(/stored compressed/) });
  });
});
