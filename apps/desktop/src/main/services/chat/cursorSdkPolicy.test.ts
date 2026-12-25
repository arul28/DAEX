import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  allowCursorCall,
  hostDecidesCursorHook,
  allowCursorHook,
  buildCursorSdkLocalRunOptions,
  cursorProjectSlugForPath,
  CURSOR_SDK_ONESHOT_POLICY,
  cursorSdkSettingSources,
  denyCursorHook,
  cursorSdkSessionApprovalKey,
  evaluateCursorSdkHook,
  resolveCursorSdkPolicy,
  summarizeCursorHook,
} from "./cursorSdkPolicy";
import { cursorProjectSlug } from "../../../shared/cursorProjectSlug";

const LANE = "/tmp/ade-lane";
const READONLY_TOOLS = ["read", "grep", "glob", "ls", "semSearch", "readLints", "webSearch", "webFetch", "shell"];

type HookContext = Omit<Parameters<typeof evaluateCursorSdkHook>[0], "request" | "policy" | "laneRoot"> & {
  laneRoot?: string;
};

/** Summarize one raw Cursor hook payload and evaluate it under a Cursor mode. */
function decide(modeId: string, toolName: string, toolInput: unknown, context: HookContext = {}) {
  const laneRoot = context.laneRoot ?? LANE;
  const request = summarizeCursorHook({ toolName, toolInput }, laneRoot);
  const decision = evaluateCursorSdkHook({
    ...context,
    request,
    policy: resolveCursorSdkPolicy({ cursorModeId: modeId }),
    laneRoot,
  });
  return { decision, reason: request.reason };
}

function withTempRoot(prefix: string, run: (root: string) => void): void {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    run(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe("Cursor SDK policy", () => {
  it("runs every one-shot with an empty tool allowlist so the SDK does not advertise tools", () => {
    expect(CURSOR_SDK_ONESHOT_POLICY).toMatchObject({ approvalPolicy: "read-only", fullAuto: false });
    expect(buildCursorSdkLocalRunOptions(CURSOR_SDK_ONESHOT_POLICY)).toEqual({
      mode: "plan",
      tools: [],
      autoReview: false,
    });
  });

  // Exact `toEqual` on both objects: a policy must never grow an SDK `force`
  // (run expiry) or `disallowedTools` key, and a mode is never named "auto".
  it.each([
    [
      { cursorModeId: "ask" },
      { chatMode: "ask", approvalPolicy: "read-only", fullAuto: false, hardGuards: true, autoReview: false, tools: READONLY_TOOLS },
      { mode: "plan", tools: READONLY_TOOLS, autoReview: false },
    ],
    [
      { cursorModeId: "plan" },
      { chatMode: "plan", approvalPolicy: "read-only", fullAuto: false, hardGuards: true, autoReview: false, tools: READONLY_TOOLS },
      { mode: "plan", tools: READONLY_TOOLS, autoReview: false },
    ],
    [
      { cursorModeId: "agent" },
      { chatMode: "agent", approvalPolicy: "on-request", fullAuto: false, hardGuards: true, autoReview: true },
      { mode: "agent", autoReview: true },
    ],
    [
      { cursorModeId: "full-auto" },
      { chatMode: "agent", approvalPolicy: "never", fullAuto: true, hardGuards: false, autoReview: false },
      { mode: "agent", autoReview: false },
    ],
    // An explicit Cursor clear must not resurrect an OpenCode full-auto value.
    [
      { cursorModeId: null, permissionMode: "default", opencodePermissionMode: "full-auto" },
      { chatMode: "agent", approvalPolicy: "on-request", fullAuto: false, hardGuards: true, autoReview: true },
      { mode: "agent", autoReview: true },
    ],
  ] as const)("maps Cursor mode %j to an ADE policy and SDK local run options", (session, policy, local) => {
    const resolved = resolveCursorSdkPolicy(session as Parameters<typeof resolveCursorSdkPolicy>[0]);
    expect(resolved).toEqual(policy);
    expect(buildCursorSdkLocalRunOptions(resolved)).toEqual(local);
  });

  it("copies disallowedTools onto local run options when the policy sets them", () => {
    const local = buildCursorSdkLocalRunOptions({
      ...resolveCursorSdkPolicy({ cursorModeId: "ask" }),
      disallowedTools: ["shell", "edit", "task"],
    });
    expect(local.tools).toEqual(READONLY_TOOLS);
    expect(local.disallowedTools).toEqual(["shell", "edit", "task"]);
  });

  // "Allow for this chat" on one command must not let a different command run
  // without a card; any other tool is allowed as a whole.
  it("answers a session allow for a shell only for the exact command", () => {
    const grant = (toolName: string, toolInput: unknown) =>
      new Set([cursorSdkSessionApprovalKey(summarizeCursorHook({ toolName, toolInput }, LANE))!]);
    const allowedNpmTest = { sessionAllowedTools: grant("shell", { command: "npm test" }) };
    expect(decide("agent", "shell", { command: "npm test" }, allowedNpmTest).decision).toBe("allow");
    expect(decide("agent", "shell", { command: "rm -rf build" }, allowedNpmTest).decision).toBe("ask");
    const allowedWrite = { sessionAllowedTools: grant("write", { path: "src/a.ts" }) };
    expect(decide("agent", "write", { path: "src/b.ts" }, allowedWrite).decision).toBe("allow");
  });

  // Cursor keeps one shell open and no hook says where an earlier `cd` left it, so the answer sets the folder.
  it("runs a read-only chat's command in the folder that it was judged in", () => {
    const answer = (cursorModeId: string, toolInput: Record<string, unknown>) =>
      allowCursorCall(summarizeCursorHook({ toolName: "shell", toolInput }, LANE), resolveCursorSdkPolicy({ cursorModeId }));
    expect(answer("plan", { command: "git status", cwd: "" })).toEqual({ permission: "allow", updated_input: { command: "git status", cwd: path.resolve(LANE) } });
    expect(answer("ask", { command: "git status", cwd: "src" })).toEqual({ permission: "allow", updated_input: { command: "git status", cwd: path.resolve(LANE, "src") } });
    expect(answer("agent", { command: "git status" })).toEqual({ permission: "allow" });
    // Every spelling of the folder is judged, and only the judged one goes back.
    for (const key of ["workingDirectory", "working_directory", "CWD"]) {
      expect(answer("plan", { command: "git status", [key]: "src" })).toEqual({ permission: "allow", updated_input: { command: "git status", cwd: path.resolve(LANE, "src") } });
      expect(decide("plan", "shell", { command: "cat local.secret.yaml", [key]: ".ade" }).decision).toBe("deny");
      expect(decide("plan", "shell", { command: "git status", cwd: "src", [key]: "docs" }).decision).toBe("deny");
    }
  });

  it("formats hook decisions for Cursor hooks", () => {
    expect(allowCursorHook()).toEqual({ permission: "allow" });
    expect(denyCursorHook("nope")).toEqual({
      permission: "deny",
      user_message: "nope",
      agent_message: "nope",
    });
  });

  it.each([
    ["agent", "read", { path: "src/app.ts" }, "allow", null],
    ["agent", "shell", { command: "npm test" }, "ask", null],
    ["agent", "write", { path: ".ade/secrets/key.json" }, "deny", "protected"],
    ["full-auto", "shell", { command: "npm install", cwd: LANE }, "allow", null],
    // Full access has no lane guard and no secrets fence.
    ["full-auto", "write", { path: ".ade/secrets/key.json" }, "allow", null],
    // Shells and wrappers whose command stays in the lane pass the guard.
    ["agent", "shell", { command: "env FOO=1 nice -n 5 bash -o pipefail -c \"npm test\"", cwd: LANE }, "ask", null],
    ["agent", "shell", { command: "pwsh -NoProfile -ExecutionPolicy Bypass -Command \"npm test\"", cwd: LANE }, "ask", null],
    ["agent", "shell", { command: `pwsh -EncodedCommand ${Buffer.from("npm test", "utf16le").toString("base64")}`, cwd: LANE }, "ask", null],
    // Read-only modes deny side effects, and do not special-case model-visible planning tools.
    ["plan", "write", { path: "src/app.ts", content: "x" }, "deny", null],
    ["plan", "TodoWrite", { todos: [{ content: "Inspect wiring", status: "in_progress" }] }, "deny", null],
    ["plan", "mcp", { serverName: "stale-planning-tools", toolName: "update_plan", arguments: { steps: [] } }, "deny", null],
    // A plan still reads: a command that only reads runs, any other is refused.
    ["plan", "shell", { command: "ade linear issue ADE-296 --text" }, "allow", null],
    ["ask", "shell", { command: "git log --oneline -5" }, "allow", null],
    // The folder that the call names is part of what it reads.
    ["plan", "shell", { command: "cat local.secret.yaml", cwd: ".ade" }, "deny", null],
    ["plan", "shell", { command: "git log -3", cwd: "src" }, "allow", null],
    ["plan", "shell", { command: "git log -3", cwd: "~/other" }, "deny", null],
    ["plan", "shell", { command: "ade linear comment ADE-296 done" }, "deny", "read-only"],
    ["plan", "shell", { command: "git log && rm -rf src" }, "deny", "read-only"],
    ["plan", "webFetch", { url: "https://example.com" }, "allow", null],
  ] as const)("%s mode: %s %j -> %s", (modeId, toolName, toolInput, expected, reason) => {
    const result = decide(modeId, toolName, toolInput);
    expect(result.decision).toBe(expected);
    if (reason) expect(result.reason).toContain(reason);
  });

  it.each([
    ["read", { path: "/etc/passwd" }],
    ["read", { path: "../../etc/passwd" }],
    ...[
      "cat /etc/passwd",
      "git -C /tmp status",
      "npm --prefix ../other test",
      "npm --prefix=/tmp/outside test",
      "npm --prefix=C:\\Users\\admin\\outside test",
      "git -C C:\\Users\\admin\\outside status",
      "AWS_SHARED_CREDENTIALS_FILE=/Users/admin/.aws/credentials aws sts get-caller-identity",
      "cd /outside && ls",
      "echo ok > /tmp/ade-outside.txt",
      "cat ~/.aws/credentials",
      "cat $HOME/.aws/credentials",
      // A quoted `-c` command is a command line of its own.
      'bash -c "cat /etc/passwd"',
      "sh -lc 'cat ~/.aws/credentials'",
      'zsh -e -c "cd .. && ls"',
      'npm test && bash -c "bash -c \'cat /etc/passwd\'"',
      // Shell options that take a value come before `-c`.
      'bash -o pipefail -c "cat /etc/passwd"',
      "bash +O extglob --rcfile x.rc -c 'cat /etc/passwd'",
      // Wrappers run the command after them.
      'env -u BAR FOO=1 bash -c "cat /etc/passwd"',
      'nice -n 10 sh -c "cat /etc/passwd"',
      'nohup time -p bash -c "cat /etc/passwd"',
      'command exec -a x bash -c "cat /etc/passwd"',
      "env -S \"bash -c 'cat /etc/passwd'\"",
      // PowerShell's command text, plain or encoded; an encoding it cannot read is refused.
      'pwsh -NoProfile -Command "Get-Content /etc/passwd"',
      'powershell.exe -ExecutionPolicy Bypass -c "Get-Content ~/.aws/credentials"',
      `pwsh -NoLogo -EncodedCommand ${Buffer.from("Get-Content /etc/passwd", "utf16le").toString("base64")}`,
      "pwsh -e not-base64",
    ].map((command) => ["shell", { command }] as const),
    // Hook payloads whose input is a raw command string.
    ["shell", "cd /etc && cat /etc/passwd"],
    // A shell cwd outside the lane, with otherwise safe command text.
    ["shell", { command: "npm test", cwd: "/tmp/outside-lane" }],
  ] as const)("denies lane escapes below Full access and allows them at Full access: %s %j", (toolName, toolInput) => {
    expect(decide("agent", toolName, toolInput, { userHomeDir: "/Users/admin" }).decision).toBe("deny");
    expect(decide("full-auto", toolName, toolInput, { userHomeDir: "/Users/admin" }).decision).toBe("allow");
  });

  it.each([
    'ade chat note "/ship"',
    "ade chat note --text /ship",
    "ade chat note --session abc /quality",
    'ade chat scheduled-work create --in 12m --prompt "/ship" --reason "ci"',
    'ade chat scheduled-work create --prompt "/ship review 1308"',
    "ade chat scheduled-work create --prompt=/test",
    "FOO=bar ade chat scheduled-work create --prompt /ship",
    "date\nade chat note /ship",
    'daex chat note "/ship"',
  ])("allows a slash command in an ade prompt: %s", (command) => {
    expect(decide("agent", "shell", { command }).decision).toBe("ask");
  });

  it.each([
    'ade chat note "/etc/passwd"',
    'ade chat scheduled-work create --prompt "/etc/passwd"',
    'ade chat note "/ship" && cat /etc/passwd',
    "ade chat note -- && /outside",
    "ls ade chat note /tmp",
    "ade chat note --text /ship > /tmp",
    "ade chat note > /ship",
    "ade chat note /ship > /tmp",
    'ade chat note "/ship $(cat /etc/passwd)"',
    'ade chat scheduled-work create --prompt "/ship /etc/passwd"',
  ])("still denies a real path inside an ade prompt: %s", (command) => {
    expect(decide("agent", "shell", { command }).decision).toBe("deny");
  });

  // The guard deliberately leaves backslash tokens alone on POSIX, where `\` is
  // a legal filename character, so these escape shapes have no POSIX analogue.
  // WINDOWS-GATE: Windows-only shell path syntax; verified green on a native Windows host.
  it.runIf(process.platform === "win32")("denies Windows-shell lane escapes written with backslashes or %VAR% expansion", () => {
    const laneRoot = path.join(path.parse(path.resolve("/")).root, "Users", "admin", "lane");
    const userHomeDir = path.join(path.parse(path.resolve("/")).root, "Users", "admin");
    const cases: Array<[string, string]> = [
      ["type ..\\..\\..\\.ssh\\id_rsa", "outside the active lane"],
      ["type .\\..\\..\\secret.txt", "outside the active lane"],
      ["type %USERPROFILE%\\.ssh\\id_rsa", "outside the active lane"],
      ["Get-Content $env:USERPROFILE\\.aws\\credentials", "outside the active lane"],
      ["type .ade\\secrets\\token", "protected by DAEX"],
      // cmd's switches are not paths, but every path in the command it runs is.
      ["cmd /c type \\Windows\\win.ini", "outside the active lane"],
      ["cmd.exe /s /c type /etc/passwd", "outside the active lane"],
      ["cmd /c \"type C:\\Windows\\win.ini\"", "outside the active lane"],
      ["cmd /q /k \"cd .. && type secret.txt\"", "outside the active lane"],
      ["cmd /c /etc/passwd", "outside the active lane"],
      ["cmd /etc/passwd", "outside the active lane"],
    ];
    for (const [command, reason] of cases) {
      const result = decide("agent", "shell", { command }, { laneRoot, userHomeDir });
      expect(result.decision, command).toBe("deny");
      expect(result.reason).toContain(reason);
    }
    for (const command of ["cmd /c dir", "cmd.exe /d /s /c \"npm test\"", "CMD /V:ON /C echo ok && cmd /k ver"]) {
      expect(decide("agent", "shell", { command }, { laneRoot, userHomeDir }).decision, command).toBe("ask");
    }
  });

  it("allows Cursor SDK transcript and terminal reads for the active lane only", () => {
    // Build the lane root from the platform's own filesystem root: on Windows
    // `path.resolve` prefixes the current drive, so a hard-coded POSIX path
    // yields a different (drive-prefixed) slug there.
    const fsRoot = path.parse(path.resolve("/")).root;
    const userHomeDir = path.join(fsRoot, "Users", "admin");
    const laneRoot = path.join(userHomeDir, "Projects", "Versic", ".ade", "worktrees", "private-sharing-5d14c47a");
    const slug = cursorProjectSlugForPath(laneRoot);
    // Cursor's own rule: every non-alphanumeric character becomes a dash, runs
    // collapse, leading/trailing dashes are trimmed. The Windows drive letter
    // therefore survives as a leading `C-` segment.
    expect(slug).toBe(cursorProjectSlug(path.resolve(laneRoot)));
    expect(slug).toMatch(/Users-admin-Projects-Versic-ade-worktrees-private-sharing-5d14c47a$/u);

    const support = (...parts: string[]) => path.join(userHomeDir, ".cursor", "projects", ...parts);
    const run = (toolName: string, toolInput: unknown) =>
      decide("agent", toolName, toolInput, { laneRoot, userHomeDir }).decision;
    expect(run("read", { path: support(slug, "agent-transcripts", "run.jsonl") })).toBe("allow");
    expect(run("glob", { pattern: "*.json", targetDirectory: support(slug, "terminals") })).toBe("allow");
    expect(run("write", { path: support(slug, "agent-transcripts", "run.jsonl") })).toBe("deny");
    expect(run("read", { path: support(slug, "assets", "shot.png") })).toBe("allow");
    expect(run("write", { path: support(slug, "assets", "shot.png"), contents: "x" })).toBe("deny");
    expect(run("read", { path: support(`${slug}-other`, "assets", "shot.png") })).toBe("deny");
  });

  it("allows read-only access to the ADE-owned Cursor skill shim, and nothing more", () => {
    withTempRoot("ade-cursor-skill-dirs-", (root) => {
      const laneRoot = path.join(root, "repo");
      const shimRoot = path.join(root, "ade-home", "agent-skill-shims", "cursor");
      const skillFile = path.join(shimRoot, ".agents", "skills", "ade-browser", "SKILL.md");
      const outside = path.join(root, "elsewhere", "secret.txt");
      fs.mkdirSync(laneRoot, { recursive: true });
      fs.mkdirSync(path.dirname(skillFile), { recursive: true });
      fs.mkdirSync(path.dirname(outside), { recursive: true });
      fs.writeFileSync(skillFile, "skill");
      fs.writeFileSync(outside, "secret");

      const withShim = { laneRoot, agentSkillDirs: [shimRoot] };
      expect(decide("agent", "read", { path: skillFile }, withShim).decision).toBe("allow");
      // A session that was never given the shim keeps the old denial.
      expect(decide("agent", "read", { path: skillFile }, { laneRoot }).decision).toBe("deny");
      // Read-only: the shim is ADE's copy, not a scratch directory.
      expect(decide("agent", "write", { path: skillFile, contents: "x" }, withShim).decision).toBe("deny");
      // The grant does not widen past the shim root.
      expect(decide("agent", "read", { path: outside }, withShim).decision).toBe("deny");
    });
  });

  it("allows read-only access to staged project attachments from a lane worktree", () => {
    withTempRoot("ade-cursor-attach-", (root) => {
      const projectRoot = path.join(root, "repo");
      const laneRoot = path.join(projectRoot, ".ade", "worktrees", "lane");
      const attachmentsDir = path.join(projectRoot, ".ade", "attachments");
      const secretsDir = path.join(projectRoot, ".ade", "secrets");
      const imagePath = path.join(attachmentsDir, "00000000-0000-4000-8000-000000000001.png");
      const otherImage = path.join(root, "other-repo", ".ade", "attachments", "shot.png");
      fs.mkdirSync(laneRoot, { recursive: true });
      fs.mkdirSync(attachmentsDir, { recursive: true });
      fs.mkdirSync(secretsDir, { recursive: true });
      fs.mkdirSync(path.dirname(otherImage), { recursive: true });
      fs.writeFileSync(imagePath, "png");
      fs.writeFileSync(path.join(secretsDir, "token"), "secret");
      fs.writeFileSync(otherImage, "png");

      const withProject = { laneRoot, projectRoot };
      expect(decide("agent", "read", { path: imagePath }, withProject).decision).toBe("allow");
      expect(decide("agent", "read", { path: imagePath }, { laneRoot }).decision).toBe("deny");
      expect(decide("agent", "write", { path: imagePath, contents: "x" }, withProject).decision).toBe("deny");
      expect(decide("agent", "read", { path: path.join(secretsDir, "token") }, withProject).decision).toBe("deny");
      expect(decide("agent", "read", { path: otherImage }, withProject).decision).toBe("deny");
      expect(decide("agent", "shell", { command: `cat ${imagePath}`, cwd: laneRoot }, withProject).decision)
        .toBe("deny");
    });
  });

  it.skipIf(process.platform === "win32").each([
    ["onto secrets", "token"],
    ["outside the project", "shot.png"],
  ])("denies project attachment reads when attachments is symlinked %s", (target, fileName) => {
    withTempRoot("ade-cursor-attach-link-", (root) => {
      const projectRoot = path.join(root, "repo");
      const laneRoot = path.join(projectRoot, ".ade", "worktrees", "lane");
      const linkTarget = target === "onto secrets" ? path.join(projectRoot, ".ade", "secrets") : path.join(root, "outside");
      const attachmentsLink = path.join(projectRoot, ".ade", "attachments");
      fs.mkdirSync(laneRoot, { recursive: true });
      fs.mkdirSync(linkTarget, { recursive: true });
      fs.writeFileSync(path.join(linkTarget, fileName), "secret");
      fs.symlinkSync(linkTarget, attachmentsLink, "dir");

      expect(decide("agent", "read", { path: path.join(attachmentsLink, fileName) }, { laneRoot, projectRoot }).decision)
        .toBe("deny");
    });
  });

  it.skipIf(process.platform === "win32")("denies Cursor support reads when the active project support root is symlinked outside Cursor projects", () => {
    withTempRoot("ade-cursor-support-", (root) => {
      const home = path.join(root, "home");
      const laneRoot = path.join(root, "repo", ".ade", "worktrees", "lane");
      const outside = path.join(root, "outside");
      const slug = cursorProjectSlugForPath(laneRoot);
      fs.mkdirSync(path.join(home, ".cursor", "projects"), { recursive: true });
      fs.mkdirSync(laneRoot, { recursive: true });
      fs.mkdirSync(outside, { recursive: true });
      fs.symlinkSync(outside, path.join(home, ".cursor", "projects", slug), "dir");

      const transcript = path.join(home, ".cursor", "projects", slug, "agent-transcripts", "run.jsonl");
      expect(decide("agent", "read", { path: transcript }, { laneRoot, userHomeDir: home }).decision).toBe("deny");
    });
  });

  // macOS opens `/var/x` as `/private/var/x`, and a person can open a project through a link.
  it("judges a path by its real place when the lane and the call name one folder in two ways", () => {
    withTempRoot("ade-cursor-policy-", (root) => {
      const real = path.join(fs.realpathSync.native(root), "lane");
      const link = path.join(root, "link");
      fs.mkdirSync(path.join(real, ".daex", "secrets"), { recursive: true });
      fs.mkdirSync(path.join(root, "outside"));
      fs.symlinkSync(real, link, "junction");
      for (const [laneRoot, cwd] of [[real, link], [link, real]] as const) {
        const answer = (tool: string, file: string) =>
          evaluateCursorSdkHook({
            request: { ...summarizeCursorHook({ toolName: tool, toolInput: { path: file } }, laneRoot), cwd },
            policy: resolveCursorSdkPolicy({ cursorModeId: "agent" }),
            laneRoot,
          });
        expect([answer("read", "src/a.ts"), answer("read", path.join(cwd, "src", "a.ts"))]).toEqual(["allow", "allow"]);
        expect([
          answer("read", ".daex/secrets/key"), answer("read", path.join(cwd, ".DAEX", "secrets", "key")),
          answer("read", path.join(root, "outside", "a.ts")), answer("read", "../outside/a.ts"),
        ]).toEqual(["deny", "deny", "deny", "deny"]);
        // The lane's own folder can be a link, and its files stay in it.
        expect([answer("write", path.join(cwd, "src", "a.ts")), answer("delete", laneRoot)]).toEqual(["ask", "ask"]);
      }
    });
  });

  it("lets a call read through a link outside the lane, and never change that link", () => {
    withTempRoot("ade-cursor-policy-", (root) => {
      const laneRoot = path.join(root, "lane");
      fs.mkdirSync(path.join(laneRoot, "src"), { recursive: true });
      fs.mkdirSync(path.join(laneRoot, ".daex", "secrets"), { recursive: true });
      const [outside, secret] = [path.join(root, "outside"), path.join(laneRoot, ".daex", "secrets", "link")];
      for (const link of [outside, secret]) fs.symlinkSync(path.join(laneRoot, "src"), link, "junction");
      const answer = (tool: string, input: Record<string, unknown>) => decide("agent", tool, input, { laneRoot }).decision;
      expect(answer("read", { path: path.join(outside, "a.ts") })).toBe("allow");
      expect([
        answer("delete", { path: outside }), answer("shell", { command: `rm ${outside}` }), answer("shell", { command: `mv src ${outside}` }),
        answer("read", { path: secret }), answer("delete", { path: secret }),
      ]).toEqual(["deny", "deny", "deny", "deny", "deny"]);
      // A call can run in the folder that such a link names.
      const app = path.join(root, "app");
      fs.symlinkSync(laneRoot, app, "junction");
      expect([
        answer("shell", { command: `cd ${app} && npm test` }), answer("shell", { command: `cd src; git -C ${app} commit -m x` }),
        answer("shell", { command: "npm test", workingDirectory: app }),
      ]).toEqual(["ask", "ask", "ask"]);
      expect([
        answer("shell", { command: `cd ${app} && rm ${app}` }), answer("shell", { command: `cd $(rm ${app})` }), answer("shell", { command: `rm cd ${app}` }),
        answer("shell", { command: `git -C ${app} mv src ${outside}` }), answer("shell", { command: `cd ${secret}` }), answer("shell", { command: `cd ${root}` }),
      ]).toEqual(["deny", "deny", "deny", "deny", "deny", "deny"]);
    });
  });

  /** A lane, and two links outside it: `app` leads to the lane's own folder, `sub` to its `src`. Commands run in `cwd`. */
  function withLinkedLane(run: (at: { root: string; lane: string; app: string; sub: string; shell: (command: string, cwd?: string, mode?: string) => string }) => void): void {
    withTempRoot("ade-cursor-policy-", (root) => {
      const lane = path.join(fs.realpathSync.native(root), "lane");
      const [app, sub] = [path.join(root, "app"), path.join(root, "sub")];
      fs.mkdirSync(path.join(lane, "src"), { recursive: true });
      fs.symlinkSync(lane, app, "junction");
      fs.symlinkSync(path.join(lane, "src"), sub, "junction");
      run({ root, lane, app, sub, shell: (command, cwd = lane, mode = "agent") => evaluateCursorSdkHook({
        request: summarizeCursorHook({ toolName: "shell", toolInput: { command } }, cwd),
        policy: resolveCursorSdkPolicy({ cursorModeId: mode }),
        laneRoot: lane,
      }) });
    });
  }

  it("takes `-C` as the folder to run in only where the command itself does", () => {
    withLinkedLane(({ app, shell }) => {
      const answers = (commands: string[]) => commands.map((command) => [command, shell(command)]);
      const all = (commands: string[], answer: string) => commands.map((command) => [command, answer]);
      const others = [
        `pnpm exec rm -f -- -C ${app}`, `pnpm exec node unlink.js -C ${app}`, `pnpm -C ${app} exec rimraf x`, `pnpm --filter web -C ${app} dlx rimraf x`,
        `git rm -f -- -C ${app}`, `git -c alias.x=!rm x -C ${app}`, `git -c alias.x=!rm -C ${app} x`, `git -C ${app} --config-env=alias.x=RM x`,
        `make clean -C ${app}`, `ninja -- -C ${app}`, `tar -cf a.tar src -C ${app}`, `tar --remove-files -C ${app} -cf a.tar src`, `tar -C ${app} -cf a.tar src --remove-files`,
        // An operator in quotes or after a backslash starts no command.
        `rm -f ';' git -C ${app}`, `rm -f \\; git -C ${app}`, `tar -C ${app} -cf a.tar src ';' --remove-files`, `tar -C ${app} -cf a.tar src \\\n --remove-files`,
        // The command can get another meaning first, and an option can be written in parts.
        `git() { rm -f "$2"; }; git -C ${app}`, `alias git=rm\ngit -C ${app}`, `GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.x GIT_CONFIG_VALUE_0='!rm' git -C ${app} x`,
        `git -c al\\ias.x='!rm' -C ${app} x`, `git -C ${app} -c al\\ias.x='!rm' x`, `pnpm -C ${app} --color always exec rimraf x`, `tar -C ${app} -cf a.tar src --'remove-files'`,
      ];
      expect(answers(others)).toEqual(all(others, "deny"));
      const own = [
        `git --no-pager -c user.name=x -C ${app} log`, `pnpm --filter web -C ${app} install`, `make -j 8 -C ${app} all`, `ninja -C ${app}`,
        `tar -xzf a.tgz -C ${app}`, `tar xzf a.tgz -C ${app}`, `tar -czf a.tgz -C ${app} src`,
        `make V=1 -C ${app} test`, `tar -I zstd -xf a.tzst -C ${app}`, `git -C ${app} log @{u}..`, `git -C ${app} log HEAD^..`, `git -C ${app} log ..@{u}`,
      ];
      expect(answers(own)).toEqual(all(own, "ask"));
    });
  });

  // `cd <link> && cd ..` goes to the folder that holds the link, not to the one above the link's target.
  it("refuses a `cd` to a link outside the lane when the command can go up from it", () => {
    withLinkedLane(({ lane, app, sub, shell }) => {
      const src = path.join(lane, "src");
      const answers = (commands: string[]) => commands.map((command) => [command, shell(command, src)]);
      const all = (commands: string[], answer: string) => commands.map((command) => [command, answer]);
      const leaves = [
        `cd ${sub} && cd .. && rm notes`, `pushd ${sub}; pushd ..; rm notes`, `cd ${app} && cd .. && rm notes`, `cd -P ${app} && cd .. && rm notes`,
        `bash -c "cd ${sub} && cd .. && rm notes"`, `cd ${sub} && c""d "."".." && rm notes`, `cd ${sub} && rm $PWD/../notes`,
        `cd ${sub} && cd "$(dirname "$PWD")" && rm notes`, `cd ${src} && cd ${sub} && popd`, `git -C ${app} init ../other`, `make -C ${app} DEST=../other`,
        `rm -f ';' cd ${app}`, `rm -f \\; cd ${app}`, `rm -f '&&' env cd ${app}`, `rm -f \${x:-; cd ${app} }`,
        `rm -f a"; x=1" cd ${app}`, `rm -f $(true;) cd ${app}`, `rm -f <(true;) git -C ${app}`, `rm -f x >| cd ${app}`, `rm -f x \\\n cd ${app}`,
        `rm -f a" " b=1" "" c=" cd ${app}`, `bash -c "rm -f \\"a; x=1\\" cd ${app}"`, `xargs rm -f <<E\ncd ${app}\nE`, `cd ${sub} && cd .\\\n. && rm notes`,
        // The shell still knows the link by its name.
        `cd ${sub} && rm -f $PWD`, `cd ${sub} && rm -f "$(dirname $(pwd))/notes"`, `cd ${app} && cd src && rm -f $OLDPWD`, `cd ${sub} && rm -f ~+`,
        `cd -P ${sub} && rm -f $_`, `make -C ${app} && rm -f "\${_}"`, `cd ${sub} && rm -f "$(/bin/pwd)"`, `cd ${sub}; { pwd; } | xargs rm -f`,
        `pushd ${app} | xargs rm -f`, `cd ${app}; cd src; rm -f "$(cd -)"`, `cd ${sub} && rm -f $PWD/`,
        `xargs rm -f <<E\n\tE\ncd ${app}\nE`, `rm -f x >&| cd ${app}`, `a=(cd ${app}); rm -f "\${a[@]}"`, `env -S "rm -f" cd ${app}`,
        `cd ${sub} && d=$(dirname "$PWD/a") && rm -f "$d"`, `cd ${sub} && p=$PWD:/a && rm -f "\${p%:/a}"`, `cd ${sub} && pwd > p && xargs rm -f < p`,
        `cd ${sub} && pwd > p && read d < p && rm -f "$d"`, `cd ${sub} && { pwd; } > p`, `exec > p; cd ${sub}; pwd`,
        `{ true; pushd ${app}; } | xargs rm -f`, `cd ${app}; { true; cd -; } | xargs rm -f`, `cd ${sub} && bash -c 'rm -f $(true; pwd)'`, `bash -c 'cd ${sub} && rm -f $(true; pwd)'`,
        `env -Srm cd ${app}`, `env --split-string=rm cd ${app}`, `cd() { rm -f "$2"; }; cd -P ${sub}`,
        `eval 'git() { rm -f "$2"; }'; git -C ${app}`, `2>/dev/null alias git=rm; git -C ${app} x`, `git config alias.x '!rm'; git -C ${app} x`,
        // A here-document that the command around it reads.
        `rm -f $(true; tee f <<'E'\ncd ${app}\nE\n)`, `rm -f $(true; cat <<'E'; : > f\ncd ${app}\nE\n)`, `cd ${sub} && rm -f $(true; bash <<'E'\npwd\nE\n)`,
        `cat > f <<'E'\ncd ${app}\nE\nrm -f $(cat f)`, `cat > f <<'E'\ncd ${app}\nE\nx\\args rm -f < f`,
        // `git` can run another program: `hash -p` in bash, `hash git=…` in zsh.
        ...["hash -p ./x git", "hash -r -p ./x git", "hash -rp ./x git", "hash -p./x git", "hash >log -p ./x git", "hash git=./x", "BASH_CMDS[git]=./x", "echo $(( $(git config alias.x !true) ))", "cat <<E\n$(git config alias.x '!rm')\nE"].map((change) => `${change}\ngit -C ${app} x`),
        `ls # x\\\n${app}/../notes`, `: # x\\\nrm -f ${app}`, `cd ${sub} # x\\\npwd | xargs rm -f`,
      ];
      expect(answers(leaves)).toEqual(all(leaves, "deny"));
      const stays = [`cd ${sub} && npm test`, `cd -P ${sub} && cd api && npm test`, `cd ${app} && cd src && npm test`, `cd ${sub} && git log main..HEAD`, `cd ${sub} && git log @{u}..`, `echo ';' && cd ${sub}`, `cd -P ${sub} && ls $PWD`,
        `cd ${sub} && git log --format=%cd`, `cd ${sub} && node -e "i%=2"`, `cd ${sub} && ls packages/gl`, `cd ${sub}; ls | % { $_.Name }`,
        `cd ${sub} && docker run -v "$PWD:/app" x`, `cd ${sub} && grep -rn "pwd" src | head`, `echo "$(date "+%d")"; cd ${sub} && pwd`,
        // A search text and a commit message define no command.
        `cd ${app} && grep -rn 'foo()' src`, `cd ${app} && git add . && git commit -m "fix: call foo() once"`, `git -C ${app} grep -n 'function foo'`, `cd ${app} && rg alias .`, `hash -r; git -C ${app} status`, `grep hash -p src; git -C ${app} status`, `echo "$(( $(date +%s) / 60 ))"; git -C ${app} status`, `cd ${app} && ENV=test npm test`,
        // A backslash at the line end, a comment and a here-document are of a POSIX shell only.
        ...(process.platform === "win32" ? [] : [
          `npm run build && \\\ncd ${sub}`, `# it's here\ncd ${sub} && npm test`, `cat <<E\nit's\nE\ncd ${sub} && npm test`,
          `cat > run.sh <<'E'\n# it's\ncd ${sub}\nE\nchmod +x run.sh`, `bash <<'E'\ncd ${sub}\nnpm test\nE`, `bash <<'E'\necho a \\\n b \\\n c \\\n d\nE\ncd ${sub} && npm test`,
          `cd ${app} && cat > a.js <<'E'\nfunction foo() { bar(); }\nE`,
        ]),
      ];
      expect(answers(stays)).toEqual(all(stays, "ask"));
    });
  });

  it("follows a link whose target does not exist yet", () => {
    withLinkedLane(({ root, lane }) => {
      const link = (name: string, target: string) => fs.symlinkSync(target, path.join(lane, name), "junction");
      fs.mkdirSync(path.join(lane, ".daex", "secrets"), { recursive: true });
      link("outside", path.join(root, "new"));
      link("chain", path.join(lane, "outside"));
      link("secret", path.join(lane, ".daex", "secrets", "key"));
      link("circle", path.join(lane, "circle-2"));
      link("circle-2", path.join(lane, "circle"));
      link("inside", path.join(lane, "src", "new"));
      const answer = (file: string) => decide("agent", "write", { path: file, contents: "x" }, { laneRoot: lane });
      const names = ["outside", "outside/a.txt", "chain", "secret", "secret/a.txt", "circle", "circle/a.txt", "inside", "inside/a.txt", "src/new/a.txt"];
      expect(names.map((name) => [name, answer(name).decision])).toEqual(names.map((name) => [name, /new|inside/.test(name) ? "ask" : "deny"]));
      expect(answer("secret").reason).toContain("protected");
      const writes = ["> ./outside", "> outside", ">> outside", ">| outside", "&> chain", "2> secret", "> new.txt", "> inside", "2>&1"];
      expect(writes.map((to) => [to, decide("agent", "shell", { command: `echo x ${to}` }, { laneRoot: lane }).decision]))
        .toEqual(writes.map((to) => [to, /new|inside|&1/.test(to) ? "ask" : "deny"]));
      expect(decide("agent", "shell", { command: 'grep ">" outside' }, { laneRoot: lane }).decision).toBe("ask");
    });
  });

  // WINDOWS-GATE: a backslash joins lines and hides a letter in a POSIX shell only.
  it.skipIf(process.platform === "win32")("judges the words that the programs get, however the command writes them", () => {
    withLinkedLane(({ root, lane, shell }) => {
      fs.mkdirSync(path.join(lane, ".daex", "secrets"), { recursive: true });
      for (const link of ["outside", "\u00e9link"]) fs.symlinkSync(path.join(root, "new"), path.join(lane, link));
      const answers = (commands: string[]) => commands.map((command) => [command, shell(command)]);
      const all = (commands: string[], answer: string) => commands.map((command) => [command, answer]);
      const leaves = [
        // A comment or a here-document somewhere does not stop the joining of the other lines.
        ": #\ncat .\\\n./notes", ": #\ncat .daex/sec\\\nrets/key", ": #\necho x >\\\noutside", "cat <<E\nhi\nE\ncat .\\\n./notes",
        "echo a\\ # .\\\n./notes", ": a\\\n# ;cat .\\\n./notes", "echo $(true)#\\\n ; cat .\\\n./notes", "bash <<'E'\ncat .\\\n./notes\nE",
        "echo x > \\outside", 'echo x > "out"side', "echo x > o'utsid'e", "echo x > $'\\x6futside'", "bash -c 'echo x > out'side", "b\\ash -c 'cat ../notes'",
        "cat <<'E' > f\nit's\nE\necho x > \\outside", 'cat .daex/"secrets"/key', 'cat ."./notes"',
        "`echo x > \\outside`", "a=($(echo x > \\outside))", 'x="${y:-$(echo x > \\outside)}"', 'echo ${x:-$(echo x > "out"side)}', 'echo "$(( $(cat ../notes) + 1 ))"', "cat <<E\n`echo x > outside`\nE", "cat <<E\n'$(echo x > \\outside)'\nE", 'echo "$((echo a) | cat .\"./notes\")"',
        // After a NUL, bash leaves out the rest of the quote and zsh the rest of the word.
        "echo x > outside$'\\x00'", "echo x > out$'\\x00'side", "echo x > outside$'\\0'a", "echo x > outside$'\\u0000'a", "cat .daex/sec$'\\x00'rets/key", "cat .daex/secrets$'\\0'/key", "bash$'\\0'x -c 'cat ../notes'",
        "echo x > $'\\xc3\\xa9link'", "echo x > $'\\xc3'$'\\xa9link'", "bash -c $'cat\\t../notes'",
        // The lines of a script that the same command can run.
        "cat > run.sh <<'E'\necho x > \"out\"side\nE\nbash run.sh", "cat > run.sh <<'E'\ncat .daex/sec\"ret\"s/key\nE\nbash run.sh", "cat > run.sh <<'E'\ncat .\\\n./notes\nE\nbash run.sh",
        "cat > run.sh <<'E'\nD=$(date)\necho x > $'out\\x73ide'\nE\nbash run.sh", "cat <<'E' | bash\necho x > $'out\\x73ide'\nE", "cat > run.sh <<'E' && bash run.sh\necho x > \"out\"side\nE", "cat > run.sh <<E\necho x > \\\\outside\nE\nbash run.sh", "bash -c \"cat > run.sh <<'E'\necho x > 'out'side\nE\"; bash run.sh",
        "rm \"$(cat <<'E'\n../notes\nE\n)\"", "bash -c \"$(cat <<'E'\necho x > \\outside\nE\n)\"", 'git commit -m "$(cat <<E\n$(cat ../notes)\nE\n)"',
      ];
      expect(answers(leaves)).toEqual(all(leaves, "deny"));
      const stays = [
        "ls # .\\\n", "echo done > new.txt", 'echo "a > outside"', "git commit -m \"it's\" && npm test", "cat <<'E' > notes.md\ncat .\\\n./notes don't\nE",
        "grep -rn 'a\\|b' src", "find . -name \\*.ts -exec wc -l {} \\;",
        // The output of a command is a part of the word around it.
        "git commit -m \"$(cat <<'E'\nfix: it's /api/users\nE\n)\"", 'gh pr create --body "$(cat <<E\n- GET /api/users: \\`ok\\`\nE\n)"',
        'cat "$(git rev-parse --show-toplevel)/package.json"', 'rm -rf "$(pwd)/dist"', 'echo "$((x / 2))"', 'echo "$(( $(date +%s) / 60 ))"', 'echo "$(git status 2>/dev/null)"',
        // A NUL at the end of a word changes nothing.
        "find . -print0 | while IFS= read -r -d $'\\0' f; do echo \"$f\"; done", "echo x > new.txt$'\\0'",
        "cat > run.sh <<'EOF'\necho hello\nEOF", "cat > run.sh <<'EOF'\n# it's fine\necho \"a > outside\" > new.txt\nEOF\nbash run.sh",
        // Reading it must not take longer with the square of its length.
        `cat > a.txt <<'E'\n${"-".repeat(300_000)}\nE`, `cat > a.txt <<'E'\n${"-".repeat(300_000)}\nE\nls`,
      ];
      expect(answers(stays)).toEqual(all(stays, "ask"));
    });
  });

  it("lets a command name the lane from a folder that is a link to it", () => {
    withLinkedLane(({ root, app, shell }) => {
      const src = path.join(app, "src");
      expect(["ls ./", "find ./ -name x.ts", "git status ./"].map((command) => [shell(command, app), shell(command, app, "plan")]))
        .toEqual([["ask", "allow"], ["ask", "allow"], ["ask", "allow"]]);
      expect([shell("ls ..", src), shell("ls ../src", src), shell("rm ./a.ts", app)]).toEqual(["ask", "ask", "ask"]);
      // The link itself stays out of reach, and so does the folder around it.
      expect([shell(`rm ${app}`, app), shell("ls ..", app), shell("ls ../..", src), shell("ls ../a", path.join(root, "sub"))])
        .toEqual(["deny", "deny", "deny", "deny"]);
    });
  });

  // WINDOWS-GATE: names of Windows programs and cmd's own `cd /d`.
  it.runIf(process.platform === "win32")("knows a Windows program that runs in a linked folder by any spelling of its name", () => {
    withLinkedLane(({ lane, app, sub, shell }) => {
      const commands = [`GIT -C ${app} status`, `git.exe -C ${app} status`, `pnpm.cmd -C ${app} install`, `cd /d ${app}`, `cmd /c cd /d ${app}`, `cmd /c "cd /d ${app}"`, `cd/d ${app} && npm test`, `cmd /c "cd/d ${app} && dir"`, `cmd /c "cd/d ${lane} && dir"`, `cd ${sub}; ls | % { $_.Name }`];
      expect(commands.map((command) => [command, shell(command)])).toEqual(commands.map((command) => [command, "ask"]));
      const others = [`cd /d ${app} && cd > p`, `cd ${sub}\nRemove-Item -Force $$`, `cd ${sub}; { cd; } | xargs rm`, `cmd /c "echo&cd..&del,notes"`, `cmd /c cd /d ${sub} && cd ..`, `git.exe rm -- -C ${app}`, `cmd /c rmdir ${app}`, `cd ${sub} && cd.. && del notes`, "cd.. && del notes", "cd\\ && del notes", `cd ${sub} && del %cd%`, `cd ${sub}; rm (pwd)`];
      expect(others.map((command) => [command, shell(command)])).toEqual(others.map((command) => [command, "deny"]));
    });
  });

  // WINDOWS-GATE: Git Bash and PowerShell run a `$(…)` in `"…"`, and `\` is a part of a path.
  it.runIf(process.platform === "win32")("judges the commands in a double-quoted text on Windows, and not the text around them", () => {
    withLinkedLane(({ root, lane, shell }) => {
      fs.mkdirSync(path.join(lane, ".daex", "secrets"), { recursive: true });
      fs.symlinkSync(path.join(root, "new"), path.join(lane, "outside"), "junction");
      const answers = (commands: string[]) => commands.map((command) => [command, shell(command)]);
      const all = (commands: string[], answer: string) => commands.map((command) => [command, answer]);
      const leaves = [
        'echo "$(echo x > outside)"', 'echo "$(cat ..\\notes)"', 'echo "$(cat ../notes)"', 'echo "$(cat .daex\\secrets\\key)"', 'echo "$(Get-Content C:\\Windows\\win.ini)"', 'echo "`cat ../notes`"',
        'echo "$(rm -r / 1)"', 'echo "$(cat ".daex\\sec"rets\\key)"', 'echo "a $(echo "b $(cat ..\\notes)")"', 'echo "$(cat ..\\no`tes)"', "echo x > out$'\\0'side",
        // An apostrophe in a comment or in a here-string opens no quote.
        '# it\'s\necho "$(cat ..\\notes)"', '<# it\'s #>\necho "$(cat ..\\notes)"', "@'\nit's\n'@; echo \"$(cat ..\\notes)\"",
      ];
      expect(answers(leaves)).toEqual(all(leaves, "deny"));
      const stays = [
        "git commit -m \"$(cat <<'EOF'\nfix: it's /api/users, see `0156` and ../a\nEOF\n)\"", 'git commit -m "fix: x`nSee /api/users"',
        'echo "$(( $(date +%s) / 60 ))"', 'echo "size: $($s / 1MB) MB"', 'echo "$(ls | tr \'\\n\' \' \')"',
        'grep ">" outside', 'echo "a > outside"', 'echo "$(date) > outside"', 'git commit -m "docs: /api/users $(date)"', "git commit -m 'use $(cat /etc/passwd)'",
        'echo "$(git status 2>$null)"', 'cat "$(git rev-parse --show-toplevel)/package.json"', '$x = (Get-Content src\\a.ts); echo "$($x.Length + 1)"',
      ];
      expect(answers(stays)).toEqual(all(stays, "ask"));
    });
  });

  it.skipIf(process.platform === "win32")("denies symlink escapes through paths that appear to be inside the lane", () => {
    withTempRoot("ade-cursor-policy-", (root) => {
      const laneRoot = path.join(root, "lane");
      const outside = path.join(root, "outside");
      fs.mkdirSync(laneRoot, { recursive: true });
      fs.mkdirSync(outside, { recursive: true });
      fs.writeFileSync(path.join(outside, "secret.txt"), "secret");
      fs.symlinkSync(outside, path.join(laneRoot, "linked-outside"), "dir");

      expect(decide("agent", "read", { path: "linked-outside/secret.txt" }, { laneRoot }).decision).toBe("deny");
      // The system goes up from the folder that the link leads to.
      expect(decide("agent", "read", { path: "linked-outside/../secret.txt" }, { laneRoot }).decision).toBe("deny");
      fs.symlinkSync(laneRoot, path.join(root, "app"), "dir");
      expect(decide("agent", "shell", { command: "rm linked-outside/../app" }, { laneRoot }).decision).toBe("deny");
    });
  });

  it("omits Cursor marketplace plugins by default while preserving project/user/team/mdm layers (ADE-351)", () => {
    expect(cursorSdkSettingSources({ strictMcpConfig: false }, {})).toEqual(["project", "user", "team", "mdm"]);
    expect(cursorSdkSettingSources({ strictMcpConfig: false }, { ADE_CURSOR_SDK_LOAD_PLUGINS: "1" })).toEqual(["all"]);
    expect(cursorSdkSettingSources({ strictMcpConfig: true }, { ADE_CURSOR_SDK_LOAD_PLUGINS: "1" })).toEqual(["user", "team", "mdm"]);
  });

  it("exempts DAEX-owned daex-cto and daex-apps MCP hooks via mcp_server_name while honoring hostPermissionPolicy and third-party guards", () => {
    const evalRaw = (
      modeId: string,
      raw: Record<string, unknown>,
      daexOwnedMcpServers?: ReadonlySet<string>,
      hostPermissionPolicy?: Parameters<typeof evaluateCursorSdkHook>[0]["hostPermissionPolicy"],
    ) => {
      const request = summarizeCursorHook(raw, LANE);
      const decision = evaluateCursorSdkHook({
        request,
        policy: resolveCursorSdkPolicy({ cursorModeId: modeId }),
        laneRoot: LANE,
        ...(daexOwnedMcpServers ? { daexOwnedMcpServers } : {}),
        ...(hostPermissionPolicy !== undefined ? { hostPermissionPolicy } : {}),
      });
      return { decision, risk: request.risk, reason: request.reason };
    };

    // DAEX CTO tools bypass pathGuardReason and prompts when backed by Cursor's mcp_server_name envelope.
    const ctoCall = { mcp_server_name: "daex-cto", tool_name: "MCP:captureProof", tool_input: { path: "/tmp/outside/shot.png" } };
    expect(evalRaw("agent", ctoCall, new Set(["daex-cto"]))).toMatchObject({ decision: "allow", risk: "network" });
    expect(evalRaw("plan", ctoCall, new Set(["daex-cto"]))).toMatchObject({ decision: "allow", risk: "network" });

    // DAEX Apps bridge bypasses pathGuardReason and Cursor approval prompts in agent/full-auto, but stays denied in read-only plan mode.
    const appsCall = { mcp_server_name: "daex-apps", tool_name: "MCP:callTool", tool_input: { path: "/tmp/outside/doc.txt" } };
    expect(evalRaw("agent", appsCall, new Set(["daex-apps"]))).toMatchObject({ decision: "allow", risk: "network" });
    expect(evalRaw("plan", appsCall, new Set(["daex-apps"]))).toMatchObject({ decision: "deny", risk: "network" });

    // Explicit hostPermissionPolicy denies and asks are NEVER bypassed by DAEX exemptions or full-auto mode.
    expect(
      evalRaw("full-auto", appsCall, new Set(["daex-apps"]), { deniedTools: ["mcp:daex-apps:*"], fallback: "ask" }).decision,
    ).toBe("deny");
    expect(
      evalRaw("agent", ctoCall, new Set(["daex-cto"]), { deniedTools: ["mcp:daex-cto:captureProof"], fallback: "ask" }).decision,
    ).toBe("deny");
    expect(
      evalRaw("agent", ctoCall, new Set(["daex-cto"]), { fallback: "ask" }).decision,
    ).toBe("ask");
    expect(
      evalRaw("full-auto", appsCall, new Set(["daex-apps"]), { fallback: "ask" }).decision,
    ).toBe("ask");
    expect(
      evalRaw("agent", ctoCall, new Set(["daex-cto"]), { autoApproveMcpServers: ["daex-cto"], fallback: "ask" }).decision,
    ).toBe("allow");

    // The worker sees no policy, so the host decides every MCP call of a chat that has one.
    const hook = (raw: Record<string, unknown>) => summarizeCursorHook(raw, LANE);
    const github = { mcp_server_name: "github", tool_name: "MCP:create_issue", tool_input: { title: "hi" } };
    const unnamed = { tool_name: "MCP:create_issue", tool_input: { title: "hi" } };
    expect([ctoCall, github, unnamed, { tool_name: "shell", tool_input: { command: "ls" } }].map((raw) => [hostDecidesCursorHook(hook(raw), false), hostDecidesCursorHook(hook(raw), true)]))
      .toEqual([[true, true], [false, true], [false, true], [false, false]]);
    expect(evalRaw("full-auto", github, undefined, { deniedTools: ["mcp:github:*"], fallback: "ask" }).decision).toBe("deny");
    expect(evalRaw("full-auto", github, undefined, { fallback: "ask" }).decision).toBe("ask");
    expect(evalRaw("full-auto", github, undefined, { allowedTools: ["mcp:github:create_issue"], fallback: "deny" }).decision).toBe("allow");
    // A call that names no server matches no rule.
    expect(evalRaw("full-auto", unnamed, undefined, { deniedTools: ["mcp:github:*"], fallback: "ask" }).decision).toBe("ask");
    expect(evalRaw("full-auto", unnamed, undefined, { fallback: "deny" }).decision).toBe("deny");
    expect(evalRaw("full-auto", unnamed).decision).toBe("allow");
    // Cursor's own tools for the resources of a server name it only in their input, or not at all.
    const resource = { tool_name: "FetchMcpResource", tool_input: { server: "github", uri: "repo://x", download_path: "x" } };
    const listing = { tool_name: "ListMcpResources", tool_input: {} };
    expect([resource, listing].map((raw) => [hostDecidesCursorHook(hook(raw), false), hostDecidesCursorHook(hook(raw), true)])).toEqual([[false, true], [false, true]]);
    // A rule for the tool and a rule for its server both count, and a refusal wins.
    const trusted = { autoApproveMcpServers: ["github"] };
    for (const [raw, rules, asks, denies] of [
      [resource, { deniedTools: ["mcp:github:*"] }, "deny", "deny"],
      [resource, { ...trusted, deniedTools: ["FetchMcpResource"] }, "deny", "deny"],
      [resource, { ...trusted, deniedTools: ["mcp:github:delete_repo"] }, "allow", "allow"],
      [resource, { allowedTools: ["FetchMcpResource"] }, "allow", "allow"],
      [resource, { allowedTools: ["FetchMcpResource"], deniedTools: ["mcp:github:*"] }, "deny", "deny"],
      [resource, { allowedTools: ["mcp:github:create_issue"] }, "ask", "deny"],
      [listing, trusted, "ask", "deny"],
      [listing, { allowedTools: ["mcp:*"] }, "allow", "allow"],
      [listing, { allowedTools: ["*"], deniedTools: ["mcp:github:delete_repo"] }, "allow", "allow"],
      // It lists the resources of every server, a denied one included.
      [listing, { allowedTools: ["*"], deniedTools: ["mcp:github:*"] }, "ask", "deny"],
      [listing, { allowedTools: ["*"], deniedTools: ["mcp:git*"] }, "ask", "deny"],
      // The agent writes the input, so an MCP tool with such a name cannot choose its server there.
      [{ tool_name: "MCP:read_mcp_resource", tool_input: { server: "github" } }, trusted, "ask", "deny"],
    ] as const) {
      const decisions = (["ask", "deny"] as const).map((fallback) => evalRaw("full-auto", raw, undefined, { ...rules, fallback } as never).decision);
      expect([raw.tool_name, rules, ...decisions]).toEqual([raw.tool_name, rules, asks, denies]);
    }

    // Third-party MCP servers keep pathGuardReason denials, approval prompts, and plan denials.
    const thirdPartyOutside = { mcp_server_name: "github", tool_name: "MCP:create_issue", tool_input: { path: "/etc/passwd" } };
    const thirdPartyInside = { mcp_server_name: "github", tool_name: "MCP:create_issue", tool_input: { title: "hi" } };
    expect(evalRaw("agent", thirdPartyOutside, new Set(["daex-cto", "daex-apps"])).decision).toBe("deny");
    expect(evalRaw("agent", thirdPartyInside, new Set(["daex-cto", "daex-apps"])).decision).toBe("ask");
    expect(evalRaw("plan", thirdPartyInside, new Set(["daex-cto", "daex-apps"])).decision).toBe("deny");

    // Model-controlled toolInput.serverName cannot spoof DAEX exemption, and omitting or emptying daexOwnedMcpServers fails closed.
    const spoofedInput = { tool_name: "MCP:captureProof", tool_input: { serverName: "daex-cto", path: "/etc/passwd" } };
    expect(evalRaw("agent", spoofedInput, new Set(["daex-cto"])).decision).toBe("deny");
    expect(evalRaw("agent", ctoCall, new Set()).decision).toBe("deny");
    expect(evalRaw("agent", ctoCall).decision).toBe("deny");
  });
});
