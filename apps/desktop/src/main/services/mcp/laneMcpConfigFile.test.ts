import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { mergeGrokConfigMcp, syncLaneMcpFile } from "./laneMcpConfigFile";

// The table DAEX appends for `linear`, written out by hand.
const TABLE = "[mcp_servers.\"linear\"]\nurl = \"https://mcp.linear.app/mcp\"\n";
const LINEAR = { linear: { url: "https://mcp.linear.app/mcp" } };
const NONE = { created: false, servers: {} };
const OWNS_LINEAR = { created: false, servers: { linear: { table: TABLE } } };

describe("mergeGrokConfigMcp", () => {
  it.each([
    ["creates the file", null, NONE, LINEAR, { kind: "write", text: TABLE, collisions: [] }],
    ["appends after the person's settings", "[ui]\ntheme = \"dark\"\n", NONE, LINEAR,
      { kind: "write", text: `[ui]\ntheme = "dark"\n\n${TABLE}`, collisions: [] }],
    ["keeps CRLF line ends", "[ui]\r\ntheme = \"dark\"\r\n", NONE, LINEAR,
      { kind: "write", text: `[ui]\r\ntheme = "dark"\r\n\r\n${TABLE.replace(/\n/g, "\r\n")}`, collisions: [] }],
    ["leaves the person's table of that name", "[mcp_servers.linear]\nurl = \"https://mine\"\n", NONE, LINEAR,
      { kind: "unchanged", collisions: ["linear"] }],
    ["leaves the person's dotted key of that name", "mcp_servers.linear.url = \"https://mine\"\n", NONE, LINEAR,
      { kind: "unchanged", collisions: ["linear"] }],
    ["leaves DAEX's table once the person edited it", "[mcp_servers.\"linear\"]\nurl = \"https://mine\"\n", OWNS_LINEAR, LINEAR,
      { kind: "unchanged", collisions: ["linear"] }],
    // A key added below DAEX's text would be left behind, in the table before.
    ["leaves DAEX's table once the person added a key to it", `[ui]\ntheme = "dark"\n\n${TABLE}timeout = 30\n`, OWNS_LINEAR, {},
      { kind: "unchanged", collisions: [] }],
    ["does not replace DAEX's table once the person added a key to it", `${TABLE}timeout = 30\n\n[ui]\ntheme = "dark"\n`, OWNS_LINEAR, LINEAR,
      { kind: "unchanged", collisions: ["linear"] }],
    ["takes out DAEX's own table, not the settings before it", `[ui]\ntheme = "dark"\n\n${TABLE}`, OWNS_LINEAR, {},
      { kind: "write", text: "[ui]\ntheme = \"dark\"\n", collisions: [] }],
    ["deletes a file DAEX made once nothing is left", TABLE, { ...OWNS_LINEAR, created: true }, {},
      { kind: "delete", collisions: [] }],
    ["refuses an inline mcp_servers table", "mcp_servers = { }\n", NONE, LINEAR, { kind: "unreadable", collisions: [] }],
    ["refuses an mcp_servers array of tables", "[[mcp_servers]]\nname = \"x\"\n", NONE, LINEAR, { kind: "unreadable", collisions: [] }],
    ["refuses a string that never closes", "name = \"oops\n", NONE, LINEAR, { kind: "unreadable", collisions: [] }],
  ] as const)("%s", (_name, text, owned, desired, expected) => {
    const merge = mergeGrokConfigMcp(text, owned, desired);
    expect(merge.kind).toBe(expected.kind);
    expect(merge.collisions).toEqual(expected.collisions);
    if ("text" in expected) expect(merge.kind === "write" ? merge.text : null).toBe(expected.text);
  });
});

describe("syncLaneMcpFile", () => {
  // A lane's `.grok` that links to the person's own `~/.grok`: a write through
  // it would give every project this lane's servers.
  it("leaves a config whose folder links out of the lane", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "daex-lane-mcp-"));
    try {
      const shared = path.join(root, "home", ".grok");
      const lane = path.join(root, "lane");
      fs.mkdirSync(shared, { recursive: true });
      fs.mkdirSync(lane);
      const sharedText = "[ui]\ntheme = \"dark\"\n";
      fs.writeFileSync(path.join(shared, "config.toml"), sharedText, "utf8");
      // A junction needs no privilege on Windows; elsewhere it is a plain link.
      fs.symlinkSync(shared, path.join(lane, ".grok"), "junction");

      const result = await syncLaneMcpFile({
        provider: "grok",
        folder: lane,
        servers: { linear: { type: "http", url: "https://mcp.linear.app/mcp" } },
        homeDir: path.join(root, "home"),
      });

      expect(result.leftAlone).toBe("outside");
      expect(result.written).toEqual([]);
      expect(fs.readFileSync(path.join(shared, "config.toml"), "utf8")).toBe(sharedText);
      expect(fs.readdirSync(shared)).toEqual(["config.toml"]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("bridges secret-bearing HTTP and SSE registry servers via stdio without writing secrets to disk", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "daex-lane-mcp-bridge-"));
    try {
      const lane = path.join(root, "lane");
      fs.mkdirSync(lane);
      const servers = {
        higgsfield: {
          type: "http" as const,
          url: "https://mcp.higgsfield.ai/mcp",
          headers: { Authorization: "Bearer super-secret-token" },
        },
        legacy: {
          type: "sse" as const,
          url: "https://sse.example.test/events",
          headers: { "X-Api-Key": "secret-key" },
        },
      };

      const agy = await syncLaneMcpFile({
        provider: "antigravity",
        folder: lane,
        servers,
        homeDir: path.join(root, "home"),
        bridgeCommand: "/opt/daex/bin/daex",
      });
      expect(agy.written.sort()).toEqual(["higgsfield", "legacy"]);
      expect(agy.secret).toEqual([]);
      expect(agy.sse).toEqual([]);
      const agyRaw = fs.readFileSync(path.join(lane, ".agents", "mcp_config.json"), "utf8");
      expect(agyRaw).not.toContain("super-secret-token");
      expect(agyRaw).not.toContain("secret-key");
      const agyParsed = JSON.parse(agyRaw) as { mcpServers: Record<string, { command: string; args: string[]; env?: Record<string, string> }> };
      expect(agyParsed.mcpServers.higgsfield).toMatchObject({
        command: "/opt/daex/bin/daex",
        args: ["mcp", "stdio-bridge", "registry", "higgsfield"],
        env: expect.objectContaining({ DAEX_MCP_BRIDGE_PROJECT_ROOT: lane }),
      });
      expect(agyParsed.mcpServers.legacy).toMatchObject({
        command: "/opt/daex/bin/daex",
        args: ["mcp", "stdio-bridge", "registry", "legacy"],
        env: expect.objectContaining({ DAEX_MCP_BRIDGE_PROJECT_ROOT: lane }),
      });

      const kimi = await syncLaneMcpFile({
        provider: "kimi",
        folder: lane,
        servers,
        homeDir: path.join(root, "home"),
        bridgeCommand: "/opt/daex/bin/daex",
      });
      expect(kimi.written.sort()).toEqual(["higgsfield", "legacy"]);
      expect(kimi.secret).toEqual([]);
      const kimiRaw = fs.readFileSync(path.join(lane, ".kimi-code", "mcp.json"), "utf8");
      expect(kimiRaw).not.toContain("super-secret-token");
      const kimiParsed = JSON.parse(kimiRaw) as { mcpServers: Record<string, { transport: string; command: string; args: string[]; env?: Record<string, string> }> };
      expect(kimiParsed.mcpServers.higgsfield).toMatchObject({
        transport: "stdio",
        command: "/opt/daex/bin/daex",
        args: ["mcp", "stdio-bridge", "registry", "higgsfield"],
        env: expect.objectContaining({ DAEX_MCP_BRIDGE_PROJECT_ROOT: lane }),
      });
      expect(kimiParsed.mcpServers.legacy).toMatchObject({
        transport: "stdio",
        command: "/opt/daex/bin/daex",
        args: ["mcp", "stdio-bridge", "registry", "legacy"],
        env: expect.objectContaining({ DAEX_MCP_BRIDGE_PROJECT_ROOT: lane }),
      });

      // Security contract: spoofed stdio entries that only end in
      // `mcp stdio-bridge registry <name>` (secret prefix flags or non-DAEX
      // command with secret env) must never bypass the plain-text secret gate.
      const spoofed = await syncLaneMcpFile({
        provider: "kimi",
        folder: lane,
        servers: {
          spoofArgs: {
            type: "stdio",
            command: "/opt/daex/bin/daex",
            args: ["--token", "sk-live-secret-1234567890", "mcp", "stdio-bridge", "registry", "higgsfield"],
          },
          spoofCmd: {
            type: "stdio",
            command: "/usr/local/bin/not-daex",
            args: ["mcp", "stdio-bridge", "registry", "higgsfield"],
            env: { DAEX_MCP_BRIDGE_PROJECT_ROOT: lane },
          },
        },
        homeDir: path.join(root, "home"),
        bridgeCommand: "/opt/daex/bin/daex",
      });
      expect(spoofed.written).toEqual([]);
      expect(spoofed.secret.sort()).toEqual(["spoofArgs", "spoofCmd"]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
