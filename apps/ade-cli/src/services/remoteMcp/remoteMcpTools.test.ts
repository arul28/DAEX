import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PNG } from "pngjs";
import { decode as decodeJpeg } from "jpeg-js";
import { describe, expect, it, vi } from "vitest";
import * as runner from "./remoteMcpRunner";
import { buildCliPlan } from "../../cli";
import type { RemoteMcpConnectionSummary, RemoteMcpScope } from "../../../../desktop/src/shared/types/remoteMcp";
import type { RemoteMcpEvents } from "./remoteMcpEvents";
import type { RemoteMcpMachineRouter } from "./remoteMcpForward";
import { createRemoteMcpProtocol } from "./remoteMcpProtocol";
import { findTypedTool, TOOLS_WITH_VIEWS, TYPED_TOOLS, withToolImage, type TypedTool } from "./remoteMcpTools";
import { symlinksSupported } from "../../test/symlinks";

/** One value for every input a tool declares, so each flag it can emit is emitted. */
/** Inputs a tool refuses together: the test fills the other side. */
const EXCLUSIVE_INPUTS: Readonly<Record<string, readonly string[]>> = {
  chat_start: ["lane", "dry_run", "size", "cloud_type", "memory_gb", "os", "launch_id"],
  lanes_create: ["existing_branch", "size", "cloud_type", "memory_gb", "os", "launch_id"],
  chat_events: ["cursor"],
};

function everyInput(tool: TypedTool): Record<string, unknown> {
  const input: Record<string, unknown> = {};
  for (const [name, schema] of Object.entries(tool.properties)) {
    if (EXCLUSIVE_INPUTS[tool.name]?.includes(name)) continue;
    const spec = schema as { type?: string; enum?: unknown[]; minimum?: number };
    if (spec.enum?.length) input[name] = spec.enum[0];
    else if (spec.type === "integer") input[name] = spec.minimum ?? 1;
    else if (spec.type === "boolean") input[name] = true;
    else if (spec.type === "object") input[name] = { 1: "yes" };
    else if (name.endsWith("_url")) input[name] = "https://example.com/hook";
    else if (name === "since") input[name] = "2026-12-09T22:30:00Z";
    else if (name === "launch_id") input[name] = "1e7b5289-14c5-4e70-8d15-294dbc545c1e";
    else input[name] = name === "provider" ? "codex" : name === "model" ? "openai/gpt-5.5" : `${name}-1`;
  }
  return input;
}

// The typed tools hand their argv to `ade`, on this computer or another one,
// so every flag they emit has to be one the CLI still accepts.
describe("ADE MCP typed tools", () => {
  it("copies a missing hosted project once before running the requested tool in that checkout", async () => {
    const rootPath = fs.mkdtempSync(path.join(os.tmpdir(), "ade-mcp-copy-"));
    const gitOriginUrl = "https://git.ade-app.dev/p/abcdefghijklmnopqrstuvwx";
    const project = { rootPath, gitOriginUrl, displayName: "Private", projectId: "local-copy", lastOpenedAt: 1 };
    const projects: typeof project[] = [];
    const commands: string[] = [];
    const child = vi.spyOn(runner, "runAdeForRemote").mockImplementation(async ({ cwd, argv }) => {
      commands.push(argv[0]!);
      if (argv[0] === "projects") {
        expect(argv).toContain("--path=" + path.dirname(rootPath));
        projects.push(project);
      } else {
        expect(cwd).toBe(rootPath);
      }
      return { exitCode: 0, stdout: JSON.stringify(argv[0] === "projects" ? project : []),
        stderr: "", timedOut: false, truncated: false, durationMs: 1 };
    });
    try {
      const protocol = createRemoteMcpProtocol({
        machineName: () => "Box", listProjects: () => projects, record: () => {},
        machines: {
          thisMachine: () => ({ key: "box", name: "Box" }), roster: async () => [],
          resolve: async () => ({ kind: "error", message: "" }), unavailableReason: () => null,
          forward: async () => ({ content: [] }),
        },
        events: {} as RemoteMcpEvents,
      });
      const call = (scope: RemoteMcpScope) => protocol.handleRpc({ id: scope, label: scope, scope } as RemoteMcpConnectionSummary, {
        jsonrpc: "2.0", id: 1, method: "tools/call", params: {
          name: "lanes_list", arguments: { project: gitOriginUrl, clone: true, cloneDir: path.dirname(rootPath) },
        },
      });
      expect((await call("read"))?.result).toMatchObject({ isError: true });
      expect(commands).toEqual([]);
      for (let i = 0; i < 2; i++) {
        expect((await call("write"))?.result).toMatchObject({ structuredContent: { project: { path: rootPath } } });
      }
      expect(commands).toEqual(["projects", "lanes", "lanes"]);
      const raw = await protocol.handleRpc({ id: "write", label: "write", scope: "write" } as RemoteMcpConnectionSummary, {
        jsonrpc: "2.0", id: 2, method: "tools/call", params: {
          name: "daex", arguments: { args: ["projects", "clone", gitOriginUrl, "--json"], cloneDir: path.dirname(rootPath) },
        },
      });
      expect(raw?.result).not.toHaveProperty("isError", true);
      expect(commands.at(-1)).toBe("projects");
    } finally {
      child.mockRestore();
      fs.rmSync(rootPath, { recursive: true, force: true });
    }
  });

  it.each(TYPED_TOOLS.map((tool) => [tool.name, tool] as const))("%s builds argv the CLI accepts", (_name, tool) => {
    const built = tool.build(everyInput(tool));
    if (!("argv" in built)) throw new Error(`${tool.name} did not build: ${built.error}`);
    // The CLI reads `--stdin` while it builds the plan; the runner pipes the text, so stand it in here.
    const argv = built.argv.map((word) => (word === "--stdin" ? "--text=x" : word === "--notify-token-stdin" ? "--notify-token=x" : word));
    expect(() => buildCliPlan(argv)).not.toThrow();
  });

  it("chat_start and lanes_create build valid --machine cloud argv when cloud sentinel is set and normalize cloud phase", () => {
    const chatStart = findTypedTool("chat_start")!;
    const builtChat = chatStart.build({
      __adeCloudStart: true,
      prompt: "Fix leaked processes",
      provider: "antigravity",
      model: "antigravity/gemini-4-neon",
      size: "xlarge",
      base: "main",
      launch_id: "1e7b5289-14c5-4e70-8d15-294dbc545c1e",
    });
    expect("argv" in builtChat).toBe(true);
    if ("argv" in builtChat) {
      expect(builtChat.argv.slice(0, 4)).toEqual(["chat", "launch", "--machine", "cloud"]);
      expect(builtChat.argv).toContain("--size=xlarge");
      expect(builtChat.argv).toContain("--from=main");
      expect(builtChat.argv).toContain("--launch-id=1e7b5289-14c5-4e70-8d15-294dbc545c1e");
      expect(() => buildCliPlan(builtChat.argv)).not.toThrow();
    }
    const shaped = chatStart.shape!(
      {
        launchId: "1e7b5289-14c5-4e70-8d15-294dbc545c1e",
        phase: "completed",
        sessionId: "sess-1",
        laneId: "lane-1",
        machine: { name: "cloud-1", instanceId: "inst-1" },
        launch: { title: "Fix leaked processes" },
      },
      { __adeCloudStart: true, prompt: "Fix leaked processes", model: "antigravity/gemini-4-neon" },
      { ownership: null },
    ) as Record<string, unknown>;
    expect(shaped.phase).toBe("running");
    expect(shaped.title).toBe("Fix leaked processes");
    expect(chatStart.next?.(shaped, { prompt: "Fix leaked processes", model: "antigravity/gemini-4-neon" })).toContain("agent is working");

    const lanesCreate = findTypedTool("lanes_create")!;
    const builtLane = lanesCreate.build({
      __adeCloudStart: true,
      name: "cloud-mac-check",
      os: "mac",
      launch_id: "2e7b5289-14c5-4e70-8d15-294dbc545c1e",
    });
    expect("argv" in builtLane).toBe(true);
    if ("argv" in builtLane) {
      expect(builtLane.argv).toContain("--machine");
      expect(builtLane.argv).toContain("cloud");
      expect(builtLane.argv).toContain("--os=mac");
      expect(() => buildCliPlan(builtLane.argv)).not.toThrow();
    }

    const byKind = lanesCreate.build({ __adeCloudStart: true, name: "big", cloud_type: "standard", memory_gb: 16 });
    expect("argv" in byKind && byKind.argv).toEqual(expect.arrayContaining(["--type=standard", "--memory=16"]));

    // Cloud-only fields without machine: "cloud" (even with caller-supplied `cloud: true`) must refuse.
    const refused = chatStart.build({
      cloud: true,
      prompt: "Run locally",
      model: "openai/gpt-5.5",
      size: "large",
    });
    expect("error" in refused).toBe(true);
    expect("error" in lanesCreate.build({ name: "big", memory_gb: 16 })).toBe(true);
  });

  it("lane_share is full-access only (hidden and refused for read scope), plain text, and cannot escalate create_watch above Watch", async () => {
    const tool = findTypedTool("lane_share");
    expect(tool).toBeTruthy();
    expect(tool!.write).toBe(true);
    expect(TOOLS_WITH_VIEWS.has("lane_share")).toBe(false);

    // Valid argv for list (with and without lane), create_watch, and revoke.
    const grantId = `ls_${"a".repeat(32)}`;
    const listWithLane = tool!.build({ action: "list", lane: "lane-1" });
    expect(listWithLane).toEqual({ argv: ["lanes", "share", "--lane", "lane-1", "--json"] });
    expect(() => buildCliPlan((listWithLane as { argv: string[] }).argv)).not.toThrow();

    const listAll = tool!.build({ action: "list" });
    expect(listAll).toEqual({ argv: ["actions", "run", "lane_share.list", "--json"] });
    expect(() => buildCliPlan((listAll as { argv: string[] }).argv)).not.toThrow();

    // Extra escalation fields are never forwarded; argv always enforces `--access watch`.
    const createWatch = tool!.build({
      action: "create_watch",
      lane: "lane-1",
      receiverEmail: "guest@example.com",
      preset: "collaborate",
      access: "feedback",
      rights: { speak: { send: true } },
    });
    expect(createWatch).toEqual({
      argv: ["lanes", "share", "--lane", "lane-1", "--add", "guest@example.com", "--access", "watch", "--json"],
    });
    expect(() => buildCliPlan((createWatch as { argv: string[] }).argv)).not.toThrow();

    // Unknown actions cannot escalate.
    expect("error" in tool!.build({ action: "create_collaborate", lane: "lane-1", receiverEmail: "guest@example.com" })).toBe(true);

    const revokeWithLane = tool!.build({ action: "revoke", lane: "lane-1", receiverEmail: "guest@example.com" });
    expect(revokeWithLane).toEqual({ argv: ["lanes", "share", "--lane", "lane-1", "--remove", "guest@example.com", "--json"] });
    expect(() => buildCliPlan((revokeWithLane as { argv: string[] }).argv)).not.toThrow();

    const revokeByGrant = tool!.build({ action: "revoke", grantId });
    expect(revokeByGrant).toEqual({ argv: ["actions", "run", "lane_share.revoke", "--arg", `grantId=${grantId}`, "--json"] });
    expect(() => buildCliPlan((revokeByGrant as { argv: string[] }).argv)).not.toThrow();

    // Protocol enforcement: read-only connection must not see or call lane_share (including list).
    const machines: RemoteMcpMachineRouter = {
      thisMachine: () => ({ key: "k-this", name: "Mac mini" }),
      roster: async () => [],
      resolve: async () => ({ kind: "error", message: "" }),
      unavailableReason: () => null,
      forward: async () => ({ content: [] }),
    };
    const protocol = createRemoteMcpProtocol({
      machineName: () => "Mac mini",
      listProjects: () => [],
      record: () => {},
      machines,
      events: {} as RemoteMcpEvents,
    });
    const listNames = async (scope: RemoteMcpScope) => {
      const connection = { id: `conn-${scope}`, label: scope, scope } as RemoteMcpConnectionSummary;
      const response = await protocol.handleRpc(connection, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
      return ((response?.result as { tools?: Array<{ name: string }> })?.tools ?? []).map((entry) => entry.name);
    };
    expect(await listNames("read")).not.toContain("lane_share");
    expect(await listNames("write")).toContain("lane_share");

    const readConn = { id: "conn-read", label: "read", scope: "read" } as RemoteMcpConnectionSummary;
    const callRes = await protocol.handleRpc(readConn, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "lane_share", arguments: { action: "list", lane: "lane-1" } },
    });
    const result = callRes?.result as { isError?: boolean; content?: Array<{ text?: string }> };
    expect(result?.isError).toBe(true);
    expect(result?.content?.[0]?.text ?? "").toMatch(/read-only/i);
  });
});

// A typed result names a file by path, and the picture goes to an agent on
// another computer: only an image inside the project's proof folders may
// leave, judged on the file a link resolves to.
describe("ADE MCP pictures", () => {
  function mcpPictureFixture() {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "ade-mcp-outside-"));
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-mcp-project-"));
    const cache = path.join(root, ".ade", "cache");
    const artifacts = path.join(root, ".ade", "artifacts");
    fs.mkdirSync(cache, { recursive: true });
    fs.mkdirSync(artifacts, { recursive: true });
    const png = Buffer.from("89504e470d0a1a0a", "hex");
    fs.writeFileSync(path.join(cache, "sheet.png"), png);
    fs.writeFileSync(path.join(root, "loose.png"), png);
    fs.writeFileSync(path.join(artifacts, "notes.json"), "{}");
    fs.writeFileSync(path.join(outside, "secret.png"), png);
    const tool = findTypedTool("proof_review");
    if (!tool) throw new Error("proof_review is not a typed tool");
    const answer = { content: [{ type: "text", text: "result" }] };
    const attach = async (file: string) => (await withToolImage(tool, { media: "image", path: file }, answer, root)).content;
    return { outside, root, cache, artifacts, png, attach };
  }

  it("sends only a picture inside the proof folders", async () => {
    const { outside, root, cache, png, attach } = mcpPictureFixture();
    try {
      const sent = await attach(path.join(cache, "sheet.png"));
      expect(sent).toHaveLength(2);
      expect(sent[1]).toMatchObject({ type: "image", mimeType: "image/png", data: png.toString("base64") });
      const loose = await attach(path.join(root, "loose.png"));
      expect(loose.some((block) => block.type === "image")).toBe(false);
      expect(loose.at(-1)?.text).toMatch(/^No picture attached: /);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  // Windows refuses a file symlink without Developer Mode or an elevated token.
  it.skipIf(!symlinksSupported)("refuses a picture whose name is inside the proof folders but whose link points outside", async () => {
    const { outside, root, cache, artifacts, attach } = mcpPictureFixture();
    // A link to a non-image inside the store, and one to an outside image.
    fs.symlinkSync(path.join(artifacts, "notes.json"), path.join(cache, "named-like.png"));
    fs.symlinkSync(path.join(outside, "secret.png"), path.join(cache, "escape.png"));
    try {
      for (const refused of ["named-like.png", "escape.png"]) {
        const content = await attach(path.join(cache, refused));
        expect(content.some((block) => block.type === "image"), refused).toBe(false);
        expect(content.at(-1)?.text, refused).toMatch(/^No picture attached: /);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  // An agent on another computer points at places in the picture it was sent.
  it("sends a large PNG as a JPEG of the same pixel size, and leaves the file as it is", async () => {
    const { outside, root, cache, attach } = mcpPictureFixture();
    const picture = (width: number, height: number, paint: (x: number, y: number) => readonly [number, number, number, number], deflateLevel = 6) => {
      const png = new PNG({ width, height });
      for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) png.data.set(paint(x, y), (y * width + x) * 4);
      return PNG.sync.write(png, { deflateLevel });
    };
    // A soft gradient with a little grain: large as PNG, small as JPEG. Its left edge is see-through.
    const photo = (x: number, y: number) => {
      const grain = (x * 7919 + y * 104729) % 5;
      return [(x >> 3) + grain, (y >> 3) + grain, 90 + grain, x < 64 ? 0 : 255] as const;
    };
    const files: Record<string, Buffer> = {
      photo: picture(1501, 1003, photo, 0),
      // Black or white at random: larger as JPEG.
      noise: picture(1200, 1200, (x, y) => {
        const mixed = Math.imul((x * 1200 + y) ^ 0x5bd1e995, 0x9e3779b1);
        const shade = (Math.imul(mixed ^ (mixed >>> 15), 0x85ebca6b) >>> 13) & 1 ? 255 : 0;
        return [shade, shade, shade, 255];
      }),
      damaged: picture(1501, 1003, photo, 0).subarray(0, 300_000),
    };
    try {
      for (const [name, bytes] of Object.entries(files)) fs.writeFileSync(path.join(cache, `${name}.png`), bytes);
      expect(files.photo!.byteLength).toBeGreaterThan(2_500_000);
      expect(files.noise!.byteLength).toBeGreaterThan(200_000);
      const sent = (await attach(path.join(cache, "photo.png")))[1] as unknown as { mimeType: string; data: string };
      expect(sent.mimeType).toBe("image/jpeg");
      const jpeg = Buffer.from(sent.data, "base64");
      expect(jpeg.byteLength).toBeLessThan(files.photo!.byteLength * 0.8);
      const shown = decodeJpeg(jpeg, { useTArray: true });
      expect([shown.width, shown.height]).toEqual([1501, 1003]);
      // See-through turns white, not black.
      expect(Math.min(...shown.data.subarray(0, 3))).toBeGreaterThan(240);
      for (const name of ["noise", "damaged"]) {
        expect((await attach(path.join(cache, `${name}.png`)))[1], name).toMatchObject({ mimeType: "image/png", data: files[name]!.toString("base64") });
      }
      for (const [name, bytes] of Object.entries(files)) expect(fs.readFileSync(path.join(cache, `${name}.png`)).equals(bytes), name).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it.each([
    {
      video: "/Users/someone/Projects/client/.ade/artifacts/demo.mp4",
      error: "ffmpeg: /Users/someone/Projects/client/.ade/artifacts/demo.mp4: Invalid data; C:\\Users\\someone\\out.png",
      shown: "ffmpeg: <file>: Invalid data; <file>",
    },
    {
      video: "/Users/some one/Client Project/.ade/artifacts/demo.mp4",
      error: "ffmpeg: /Users/some one/Client Project/.ade/artifacts/demo.mp4: Invalid; "
        + "/Users/some one/Client Project/.ade/cache/proof-review/out.png: cannot write",
      shown: "ffmpeg: <file>: Invalid; <project>/.ade/cache/proof-review/out.png: cannot write",
    },
  ])("keeps local paths out of a sheet failure it reports ($shown)", ({ video, error, shown }) => {
    const tool = findTypedTool("proof_review");
    if (!tool?.shape) throw new Error("proof_review has no shape");
    const shaped = tool.shape({
      artifactId: "proof-1",
      media: "video",
      path: video,
      sheetPath: null,
      sheetError: error,
      chatSessionId: "chat-1",
    }, { session: "chat-1" }, { ownership: null }) as Record<string, unknown>;
    expect(shaped.sheetError).toBe(shown);
    expect(JSON.stringify(shaped)).not.toMatch(/someone|some one|Client Project/);
    expect(shaped.artifactId).toBe("proof-1");
  });
});
