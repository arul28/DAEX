import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveAdeLayout } from "../../../shared/adeLayout";
import { isLikelyHarnessArtifactPath } from "../../../shared/harnessArtifactPaths";
import {
  readAllowedHarnessArtifact,
  resolveAllowedHarnessArtifactPath,
} from "./harnessArtifactAccess";

describe("harnessArtifactAccess security boundary", () => {
  let fakeHome = "";
  let outsideDir = "";

  const owner = () => ({ projectRoot: outsideDir, laneRoot: outsideDir, laneId: "lane", sessionId: "chat" });

  beforeEach(async () => {
    fakeHome = await fsp.mkdtemp(path.join(os.tmpdir(), "ade-harness-home-"));
    outsideDir = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), "ade-harness-outside-")));
    await fsp.mkdir(path.join(fakeHome, ".gemini", "antigravity-cli", "brain", "conv-123"), { recursive: true });
    await fsp.mkdir(path.join(fakeHome, ".gemini", "antigravity-cli", "brain", "conv-123", ".system_generated"), { recursive: true });
    await fsp.mkdir(path.join(fakeHome, ".gemini", "antigravity-cli", "brain", "conv-123", ".user_uploaded"), { recursive: true });
    await fsp.mkdir(path.join(fakeHome, ".gemini", "antigravity-cli", "brain", "conv-123", "nested"), { recursive: true });
    await fsp.mkdir(path.join(fakeHome, ".claude", "plans", "nested"), { recursive: true });
    const { chatSessionsDir } = resolveAdeLayout(outsideDir);
    await fsp.mkdir(chatSessionsDir, { recursive: true });
    await fsp.writeFile(path.join(chatSessionsDir, "chat.json"), JSON.stringify({
      sessionId: "chat", laneId: "lane", provider: "antigravity", acpSessionId: "conv-123",
    }));
    await fsp.writeFile(path.join(chatSessionsDir, "other.json"), JSON.stringify({
      sessionId: "other", laneId: "lane", provider: "claude", sdkSessionId: "sdk-1",
      importedFrom: { mode: "continue", provider: "claude", sessionId: "removed" },
    }));
    const dir = path.join(fakeHome, ".claude", "projects", outsideDir.replace(/[^A-Za-z0-9]/gu, "-"));
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(path.join(dir, "sdk-1.jsonl"), JSON.stringify({
      sessionId: "sdk-1", cwd: outsideDir, slug: "big", message: "See ~/.claude/plans/unrelated.md",
    }));
  });

  afterEach(async () => {
    if (fakeHome) await fsp.rm(fakeHome, { recursive: true, force: true });
    if (outsideDir) await fsp.rm(outsideDir, { recursive: true, force: true });
  });

  it("allows direct .md and .txt files in Antigravity brain and Claude plans directories", async () => {
    const brainMd = path.join(fakeHome, ".gemini", "antigravity-cli", "brain", "conv-123", "implementation_plan.md");
    const brainTxt = path.join(fakeHome, ".gemini", "antigravity-cli", "brain", "conv-123", "notes.txt");
    const claudePlan = path.join(fakeHome, ".claude", "plans", "phase1-plan.md");
    await fsp.writeFile(brainMd, "# Plan\nHello", "utf8");
    await fsp.writeFile(brainTxt, "Plain text", "utf8");
    await fsp.writeFile(claudePlan, "# Claude Plan", "utf8");

    expect(await resolveAllowedHarnessArtifactPath(brainMd, { homeDir: fakeHome })).toBe(await fsp.realpath(brainMd));
    expect(await resolveAllowedHarnessArtifactPath(brainTxt, { homeDir: fakeHome })).toBe(await fsp.realpath(brainTxt));
    expect(await resolveAllowedHarnessArtifactPath("~/.claude/plans/phase1-plan.md", { homeDir: fakeHome })).toBe(
      await fsp.realpath(claudePlan),
    );

    const loaded = await readAllowedHarnessArtifact(brainMd, { owner: owner(), homeDir: fakeHome });
    expect(loaded.kind).toBe("markdown");
    expect(loaded.title).toBe("implementation_plan.md");
    expect(loaded.content).toBe("# Plan\nHello");
    expect(loaded.truncated).toBe(false);
  });

  it("requires the original project, lane and provider session even inside the same home", async () => {
    const brain = path.join(fakeHome, ".gemini", "antigravity-cli", "brain");
    const own = path.join(brain, "conv-123", "notes.md");
    const foreign = path.join(brain, "foreign", "notes.md");
    await fsp.mkdir(path.dirname(foreign));
    await fsp.writeFile(own, "own");
    await fsp.writeFile(foreign, "foreign");
    const read = (file: string, override: Partial<ReturnType<typeof owner>> = {}) =>
      readAllowedHarnessArtifact(file, { homeDir: fakeHome, owner: { ...owner(), ...override } });
    await expect(read(own, { projectRoot: fakeHome })).rejects.toThrow(/outside allowed/);
    await expect(read(own, { laneId: "sibling" })).rejects.toThrow(/outside allowed/);
    await expect(read(own, { sessionId: "other" })).rejects.toThrow(/outside allowed/);
    await expect(read(foreign)).rejects.toThrow(/outside allowed/);
    await fsp.rename(path.dirname(own), path.join(brain, "saved"));
    await fsp.symlink(path.dirname(foreign), path.dirname(own), "dir");
    await expect(read(own)).rejects.toThrow(/outside allowed/);
  });

  it("blocks .system_generated, .user_uploaded, dotfiles, nested subdirs, and non-markdown extensions", async () => {
    const sysGen = path.join(fakeHome, ".gemini", "antigravity-cli", "brain", "conv-123", ".system_generated", "out.md");
    const userUp = path.join(fakeHome, ".gemini", "antigravity-cli", "brain", "conv-123", ".user_uploaded", "note.md");
    const dotfile = path.join(fakeHome, ".claude", "plans", ".secret.md");
    const nestedBrain = path.join(fakeHome, ".gemini", "antigravity-cli", "brain", "conv-123", "nested", "plan.md");
    const nestedPlan = path.join(fakeHome, ".claude", "plans", "nested", "plan.md");
    const jsonFile = path.join(fakeHome, ".gemini", "antigravity-cli", "brain", "conv-123", "transcript.jsonl");
    const shellFile = path.join(fakeHome, ".claude", "plans", "run.sh");

    for (const file of [sysGen, userUp, dotfile, nestedBrain, nestedPlan, jsonFile, shellFile]) {
      await fsp.writeFile(file, "blocked", "utf8");
      expect(await resolveAllowedHarnessArtifactPath(file, { homeDir: fakeHome })).toBeNull();
    }
  });

  it("defends against .. traversal and symlink escapes outside the allowlisted root", async () => {
    const secretFile = path.join(outsideDir, "secret.md");
    await fsp.writeFile(secretFile, "TOP SECRET", "utf8");

    const symlinkInPlans = path.join(fakeHome, ".claude", "plans", "escape.md");
    const symlinkInBrain = path.join(fakeHome, ".gemini", "antigravity-cli", "brain", "conv-123", "escape.md");
    await fsp.symlink(secretFile, symlinkInPlans);
    await fsp.symlink(secretFile, symlinkInBrain);

    expect(await resolveAllowedHarnessArtifactPath(symlinkInPlans, { homeDir: fakeHome })).toBeNull();
    expect(await resolveAllowedHarnessArtifactPath(symlinkInBrain, { homeDir: fakeHome })).toBeNull();

    const traversal = path.join(fakeHome, ".claude", "plans", "..", "..", "outside.md");
    expect(await resolveAllowedHarnessArtifactPath(traversal, { homeDir: fakeHome })).toBeNull();

    // Reject Windows UNC and device namespace paths before any filesystem probe.
    expect(await resolveAllowedHarnessArtifactPath("\\\\evil-host\\share\\.claude\\plans\\p.md", { homeDir: fakeHome, platform: "win32" })).toBeNull();
    expect(await resolveAllowedHarnessArtifactPath("//evil-host/share/.claude/plans/p.md", { homeDir: fakeHome })).toBeNull();
    expect(await resolveAllowedHarnessArtifactPath("\\\\?\\UNC\\evil-host\\share\\p.md", { homeDir: fakeHome, platform: "win32" })).toBeNull();

    await expect(readAllowedHarnessArtifact(symlinkInPlans, { owner: owner(), homeDir: fakeHome })).rejects.toThrow(/outside allowed/);

    // H14: Reject root redirection when `~/.claude/plans` itself is a symlink (even to another folder inside home).
    const redirectedHome = await fsp.mkdtemp(path.join(os.tmpdir(), "ade-harness-redir-"));
    try {
      const docsDir = path.join(redirectedHome, "Documents");
      await fsp.mkdir(docsDir, { recursive: true });
      await fsp.writeFile(path.join(docsDir, "private.md"), "PRIVATE DOCS", "utf8");
      await fsp.mkdir(path.join(redirectedHome, ".claude"), { recursive: true });
      await fsp.symlink(docsDir, path.join(redirectedHome, ".claude", "plans"));
      const redirectedPath = path.join(redirectedHome, ".claude", "plans", "private.md");
      expect(await resolveAllowedHarnessArtifactPath(redirectedPath, { homeDir: redirectedHome })).toBeNull();
      await expect(readAllowedHarnessArtifact(redirectedPath, { owner: owner(), homeDir: redirectedHome })).rejects.toThrow(/outside allowed/);
    } finally {
      await fsp.rm(redirectedHome, { recursive: true, force: true });
    }
  });

  it("retains Claude plan ownership across a large tool result without trusting a mentioned path", async () => {
    const dir = path.join(fakeHome, ".claude", "projects", outsideDir.replace(/[^A-Za-z0-9]/gu, "-"));
    const laneRoot = path.join(fakeHome, "lane-alias");
    await fsp.symlink(outsideDir, laneRoot, "junction");
    const message = "See ~/.claude/plans/unrelated.md " + "a".repeat(512 * 1024);
    await fsp.appendFile(path.join(dir, "sdk-1.jsonl"), "\n" + JSON.stringify({ message }));
    const read = (name: string) => readAllowedHarnessArtifact("~/.claude/plans/" + name, {
      owner: { ...owner(), laneRoot, sessionId: "other" }, homeDir: fakeHome,
    });
    for (const name of ["big.md", "unrelated.md"]) {
      await fsp.writeFile(path.join(fakeHome, ".claude", "plans", name), name);
    }
    await expect(read("big.md")).resolves.toMatchObject({ content: "big.md" });
    await expect(read("unrelated.md")).rejects.toThrow(/outside allowed/);
    // A verified plan must lose access if its transcript is replaced.
    const log = path.join(dir, "sdk-1.jsonl");
    await fsp.rename(log, log + ".previous");
    await fsp.writeFile(log, JSON.stringify({ sessionId: "sdk-1", cwd: outsideDir, slug: "replacement" }));
    await expect(read("big.md")).rejects.toThrow(/outside allowed/);
  });

  it("caps read size and marks truncated files", async () => {
    const bigPlan = path.join(fakeHome, ".claude", "plans", "big.txt");
    await fsp.writeFile(bigPlan, "a".repeat(4096), "utf8");

    const loaded = await readAllowedHarnessArtifact(bigPlan, { owner: { ...owner(), sessionId: "other" }, homeDir: fakeHome, maxBytes: 1024 });
    expect(loaded.kind).toBe("text");
    expect(loaded.truncated).toBe(true);
    expect(loaded.content.length).toBe(1024);
  });

  it("matches POSIX and Windows harness artifact paths syntactically while rejecting unsafe paths", () => {
    expect(isLikelyHarnessArtifactPath("/Users/admin/.gemini/antigravity-cli/brain/conv-1/plan.md")).toBe(true);
    expect(isLikelyHarnessArtifactPath("C:\\Users\\admin\\.gemini\\antigravity-cli\\brain\\conv-1\\walkthrough.md")).toBe(true);
    expect(isLikelyHarnessArtifactPath("C:/Users/admin/.claude/plans/my-plan.md")).toBe(true);
    expect(isLikelyHarnessArtifactPath("~/.claude/plans/notes.txt")).toBe(true);

    expect(isLikelyHarnessArtifactPath("/Users/admin/.gemini/antigravity-cli/brain/conv-1/.system_generated/a.md")).toBe(false);
    expect(isLikelyHarnessArtifactPath("/Users/admin/.gemini/antigravity-cli/brain/conv-1/a.json")).toBe(false);
    expect(isLikelyHarnessArtifactPath("/Users/admin/.claude/plans/../settings.md")).toBe(false);
    expect(isLikelyHarnessArtifactPath("/etc/passwd")).toBe(false);
  });
});
