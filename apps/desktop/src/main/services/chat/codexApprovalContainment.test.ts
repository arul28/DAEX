import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import {
  codexApprovalAutoAccepts,
  permissionPolicyDeniesByFallback,
  codexApprovalPathStaysWithinRoot,
  codexCommandApprovalStaysWithinRoot,
  codexPermissionsStayWithinRoot,
  resolveCodexContainmentRoot,
} from "./codexApprovalContainment";

// Real directories, canonicalized. `resolvePathWithinRoot` walks the actual
// filesystem — it realpaths the root and every existing ancestor of the
// candidate — so a made-up path under `/tmp` fails on macOS for the wrong
// reason: `/tmp` is itself a symlink to `/private/tmp`.
const TEMP_ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ade-codex-containment-")));
const LANE = path.join(TEMP_ROOT, "lane");
const SANDBOX = path.join(TEMP_ROOT, "sandbox");
const OUTSIDE = path.join(TEMP_ROOT, "elsewhere");
for (const dir of [LANE, SANDBOX, OUTSIDE, path.join(SANDBOX, "app"), path.join(SANDBOX, "src")]) {
  fs.mkdirSync(dir, { recursive: true });
}

afterAll(() => {
  fs.rmSync(TEMP_ROOT, { recursive: true, force: true });
});

describe("resolveCodexContainmentRoot", () => {
  it("uses the policy's sandboxRoot when it names one", () => {
    expect(resolveCodexContainmentRoot({ permissionPolicy: { fallback: "ask", sandboxRoot: SANDBOX } }, LANE))
      .toBe(SANDBOX);
  });

  it("falls back to the session's own worktree", () => {
    expect(resolveCodexContainmentRoot({ permissionPolicy: { fallback: "ask" } }, LANE)).toBe(LANE);
    expect(resolveCodexContainmentRoot({}, LANE)).toBe(LANE);
  });

  it("treats a blank sandboxRoot as absent", () => {
    expect(resolveCodexContainmentRoot(
      { permissionPolicy: { fallback: "ask", sandboxRoot: "   " } },
      LANE,
    )).toBe(LANE);
  });
});

describe("codexApprovalAutoAccepts", () => {
  it("accepts under full auto, whatever the policy says", () => {
    expect(codexApprovalAutoAccepts({}, true)).toBe(true);
    expect(codexApprovalAutoAccepts({ permissionPolicy: { fallback: "ask" } }, true)).toBe(true);
  });

  // The behavior fix: a policy object is not a containment root. A host that
  // sends `{ fallback: "ask" }` is asking to be asked, and auto-accepting every
  // command in the session's own working directory is the opposite of that.
  it("accepts only when the policy named a sandboxRoot", () => {
    expect(codexApprovalAutoAccepts(
      { permissionPolicy: { fallback: "ask", sandboxRoot: SANDBOX } },
      false,
    )).toBe(true);
    expect(codexApprovalAutoAccepts({ permissionPolicy: { fallback: "ask" } }, false)).toBe(false);
    expect(codexApprovalAutoAccepts({ permissionPolicy: { fallback: "deny" } }, false)).toBe(false);
    expect(codexApprovalAutoAccepts({ permissionPolicy: { fallback: "ask", sandboxRoot: "  " } }, false))
      .toBe(false);
  });

  it("accepts nothing with no policy and no full auto", () => {
    expect(codexApprovalAutoAccepts({}, false)).toBe(false);
  });
});

describe("permissionPolicyDeniesByFallback", () => {
  it("is true only for a deny fallback", () => {
    expect(permissionPolicyDeniesByFallback({ permissionPolicy: { fallback: "deny" } })).toBe(true);
    expect(permissionPolicyDeniesByFallback({ permissionPolicy: { fallback: "ask" } })).toBe(false);
    expect(permissionPolicyDeniesByFallback({})).toBe(false);
  });
});

describe("codexApprovalPathStaysWithinRoot", () => {
  it("accepts the root and anything under it", () => {
    expect(codexApprovalPathStaysWithinRoot(SANDBOX, SANDBOX)).toBe(true);
    expect(codexApprovalPathStaysWithinRoot(SANDBOX, path.join(SANDBOX, "src", "a.ts"))).toBe(true);
  });

  it("refuses a path outside it, and a missing candidate", () => {
    expect(codexApprovalPathStaysWithinRoot(SANDBOX, OUTSIDE)).toBe(false);
    expect(codexApprovalPathStaysWithinRoot(SANDBOX, null)).toBe(false);
    expect(codexApprovalPathStaysWithinRoot(SANDBOX, "   ")).toBe(false);
  });

  it("refuses a path that climbs out", () => {
    expect(codexApprovalPathStaysWithinRoot(SANDBOX, path.join(SANDBOX, "..", "elsewhere"))).toBe(false);
  });

  // Codex records cwd as `\\?\C:\...`. Node treats that as UNC, so
  // path.relative against a plain `C:\...` sandbox is absolute and every
  // contained path looks like an escape. The strip is a no-op off win32, so
  // this runs only where the prefix is real.
  it.skipIf(process.platform !== "win32")(
    "accepts a Windows extended-length spelling of a contained path",
    () => {
      expect(codexApprovalPathStaysWithinRoot(SANDBOX, `\\\\?\\${SANDBOX}`)).toBe(true);
      expect(codexApprovalPathStaysWithinRoot(
        SANDBOX,
        `\\\\?\\${path.join(SANDBOX, "src", "a.ts")}`,
      )).toBe(true);
    },
  );
});

describe("codexCommandApprovalStaysWithinRoot", () => {
  it("checks the working directory and any escalation together", () => {
    expect(codexCommandApprovalStaysWithinRoot(SANDBOX, SANDBOX, null)).toBe(true);
    expect(codexCommandApprovalStaysWithinRoot(SANDBOX, OUTSIDE, null)).toBe(false);
    // Inside cwd, escalation reaching outside: refused.
    expect(codexCommandApprovalStaysWithinRoot(SANDBOX, SANDBOX, {
      fileSystem: { write: [path.join(OUTSIDE, "x.txt")] },
    })).toBe(false);
    expect(codexCommandApprovalStaysWithinRoot(SANDBOX, SANDBOX, {
      fileSystem: { write: [path.join(SANDBOX, "x.txt")] },
    })).toBe(true);
    // Network escalation or commands targeting paths outside sandboxRoot: refused.
    expect(codexCommandApprovalStaysWithinRoot(SANDBOX, SANDBOX, {
      network: { enabled: true },
    })).toBe(false);
    expect(codexCommandApprovalStaysWithinRoot(SANDBOX, SANDBOX, null, "ls")).toBe(true);
    expect(codexCommandApprovalStaysWithinRoot(SANDBOX, SANDBOX, null, "cat ~/.ssh/id_rsa")).toBe(false);
    expect(codexCommandApprovalStaysWithinRoot(SANDBOX, SANDBOX, null, `rm -rf ${OUTSIDE}`)).toBe(false);
    expect(codexCommandApprovalStaysWithinRoot(SANDBOX, SANDBOX, null, "cat ../elsewhere/secret.txt")).toBe(false);
    expect(codexCommandApprovalStaysWithinRoot(SANDBOX, SANDBOX, null, `echo x >${path.join(OUTSIDE, "pwn")}`)).toBe(false);
    expect(codexCommandApprovalStaysWithinRoot(SANDBOX, path.join(SANDBOX, "app"), null, "cd .. && cd .. && ls")).toBe(false);
    expect(codexCommandApprovalStaysWithinRoot(SANDBOX, path.join(SANDBOX, "app"), null, "echo ok\ncd ../..\ncat secret")).toBe(false);
    expect(codexCommandApprovalStaysWithinRoot(SANDBOX, path.join(SANDBOX, "app"), null, "cd -P ../.. && ls")).toBe(false);
    expect(codexCommandApprovalStaysWithinRoot(SANDBOX, path.join(SANDBOX, "app"), null, "if cd ../..; then ls; fi")).toBe(false);
    expect(codexCommandApprovalStaysWithinRoot(SANDBOX, SANDBOX, null, "(cd app && ls) && cat ../elsewhere/secret.txt")).toBe(false);
    expect(codexCommandApprovalStaysWithinRoot(SANDBOX, SANDBOX, null, "pushd .. && ls")).toBe(false);
    expect(codexCommandApprovalStaysWithinRoot(SANDBOX, SANDBOX, null, "popd")).toBe(false);
    expect(codexCommandApprovalStaysWithinRoot(SANDBOX, SANDBOX, null, "cd src && cat index.ts")).toBe(true);

    // Relative symlink pointing outside sandboxRoot must be refused.
    const escapeLink = path.join(SANDBOX, "escape-link");
    if (!fs.existsSync(escapeLink)) {
      fs.symlinkSync(OUTSIDE, escapeLink, process.platform === "win32" ? "junction" : "dir");
    }
    expect(codexCommandApprovalStaysWithinRoot(SANDBOX, SANDBOX, null, "cat escape-link/secret.txt")).toBe(false);
    expect(codexCommandApprovalStaysWithinRoot(SANDBOX, SANDBOX, null, "cat escape-link/*.txt")).toBe(false);
    expect(codexCommandApprovalStaysWithinRoot(SANDBOX, SANDBOX, null, "cd escape-link && ls")).toBe(false);
  });

  // A redirection target is a file written, never the command: it cannot pass
  // as a trusted system binary by standing where the command head would be.
  // A `cd` that fails (or never runs) leaves the shell where it was, so a
  // relative path after it must stay inside from both directories.
  it("checks redirection targets, and paths after a cd that may not have run", () => {
    expect(codexCommandApprovalStaysWithinRoot(SANDBOX, SANDBOX, null, ">/usr/local/bin/pwn echo x")).toBe(false);
    expect(codexCommandApprovalStaysWithinRoot(SANDBOX, SANDBOX, null, "echo x >&/usr/local/bin/pwn")).toBe(false);
    expect(codexCommandApprovalStaysWithinRoot(SANDBOX, SANDBOX, null, "echo x >out.txt 2>&1")).toBe(true);
    expect(codexCommandApprovalStaysWithinRoot(SANDBOX, SANDBOX, null, "cd missing/deep ; cat ../../x")).toBe(false);
    expect(codexCommandApprovalStaysWithinRoot(SANDBOX, SANDBOX, null, "false && cd app/src ; cat ../../x")).toBe(false);
    expect(codexCommandApprovalStaysWithinRoot(SANDBOX, SANDBOX, null, "bash -lc \"sl status -m\"")).toBe(true);
    // A wrapper is the program that runs, and PowerShell groups keep their Set-Location.
    expect(codexCommandApprovalStaysWithinRoot(
      SANDBOX, SANDBOX, null, `${path.join(OUTSIDE, "pwsh")} -NoProfile -Command 'echo ok'`,
    )).toBe(false);
    expect(codexCommandApprovalStaysWithinRoot(
      SANDBOX, path.join(SANDBOX, "app"), null, `pwsh -NoProfile -Command "(Set-Location ..); Set-Content ../pwn x"`,
    )).toBe(false);
    // Every cd can double the directories in play; past a bound the check asks instead.
    const manyCds = Array.from({ length: 8 }, (_, n) => `cd d${n}`).join(" ; ");
    expect(codexCommandApprovalStaysWithinRoot(SANDBOX, SANDBOX, null, manyCds)).toBe(false);
    expect(codexCommandApprovalStaysWithinRoot(SANDBOX, SANDBOX, null, "pwsh -NoProfile -Command 'echo ok'")).toBe(true);
  });

  // The approval does not say which shell runs the command. Bash reads
  // `C:\Users\x` as `C:Usersx`; PowerShell and cmd run the absolute path.
  it.skipIf(process.platform !== "win32")("refuses Windows path spellings that leave the root", () => {
    const pwn = path.join(OUTSIDE, "pwn");
    const drive = OUTSIDE.slice(0, 2);
    const refused = [
      `echo x >>${pwn}`,
      `echo x 2>${pwn}`,
      `echo x >"${path.join(OUTSIDE, "with space", "x")}"`,
      `echo x >${pwn.replace(/\\/g, "/")}`,
      `type \\\\server\\share\\x`,
      `type \\\\?\\${pwn}`,
      `type \\Windows\\win.ini`,
      `type ${drive}pwn`,
      `type ${pwn.replace(":", "^:")}`,
      `type %USERPROFILE%\\x`,
      `type $env:USERPROFILE\\x`,
      `Get-Content -Path:${pwn}`,
      `Get-Content FileSystem::${pwn}`,
      `Get-Content HKCU:\\Software`,
      `powershell.exe -NoProfile -Command "Get-Content ${pwn}"`,
      `powershell.exe -EncodedCommand ZQBjAGgAbwA=`,
      `tar -xf${pwn}`,
      `bash -lc "cat /tmp/x"`,
    ];
    for (const command of refused) {
      expect(codexCommandApprovalStaysWithinRoot(SANDBOX, SANDBOX, null, command), command).toBe(false);
    }
    expect(codexCommandApprovalStaysWithinRoot(
      SANDBOX, path.join(SANDBOX, "app"), null, "Set-Location .. ; Set-Location .. ; type x",
    )).toBe(false);
    const inside = path.join(SANDBOX, "src", "a.ts");
    for (const command of [
      `pwsh -NoProfile -Command "Get-Content ./README.md -Encoding utf8"`,
      `pwsh -NoProfile -Command "Set-Location -LiteralPath src; Get-Content a.ts"`,
      `rg -F "std::string" src`,
      `rg '$schema' src`,
    ]) {
      expect(codexCommandApprovalStaysWithinRoot(SANDBOX, SANDBOX, null, command), command).toBe(true);
    }
    expect(codexCommandApprovalStaysWithinRoot(
      SANDBOX, SANDBOX, null, `powershell.exe -NoProfile -Command "Get-Content ${inside}"`,
    )).toBe(true);
    expect(codexCommandApprovalStaysWithinRoot(
      SANDBOX, SANDBOX, null, `powershell.exe -NoProfile -Command 'Get-Content \\\\?\\${inside}'`,
    )).toBe(true);
  });
});

describe("codexPermissionsStayWithinRoot", () => {
  it("resolves a relative grant against the request's own cwd", () => {
    const cwd = path.join(SANDBOX, "app");
    expect(codexPermissionsStayWithinRoot(SANDBOX, cwd, {
      fileSystem: { write: ["notes.txt"] },
    })).toBe(true);
    expect(codexPermissionsStayWithinRoot(SANDBOX, cwd, {
      fileSystem: { write: [path.join("..", "..", "escape.txt")] },
    })).toBe(false);
  });

  it("skips a deny entry, which grants nothing", () => {
    expect(codexPermissionsStayWithinRoot(SANDBOX, SANDBOX, {
      fileSystem: { entries: [{ access: "deny", path: { type: "path", path: OUTSIDE } }] },
    })).toBe(true);
  });

  it("refuses a shape it does not recognize rather than guessing", () => {
    expect(codexPermissionsStayWithinRoot(SANDBOX, SANDBOX, {
      fileSystem: { entries: "not-an-array" },
    })).toBe(false);
    expect(codexPermissionsStayWithinRoot(SANDBOX, SANDBOX, {
      fileSystem: { entries: [{ access: "allow", path: { type: "unheard-of" } }] },
    })).toBe(false);
    expect(codexPermissionsStayWithinRoot(SANDBOX, SANDBOX, {
      fileSystem: { entries: [{ access: "allow", path: { type: "special", value: { kind: "home" } } }] },
    })).toBe(false);
  });

  it("resolves a project_roots subpath against the containment root itself", () => {
    expect(codexPermissionsStayWithinRoot(SANDBOX, SANDBOX, {
      fileSystem: {
        entries: [{
          access: "allow",
          path: { type: "special", value: { kind: "project_roots", subpath: "src" } },
        }],
      },
    })).toBe(true);
    expect(codexPermissionsStayWithinRoot(SANDBOX, SANDBOX, {
      fileSystem: {
        entries: [{
          access: "allow",
          path: { type: "special", value: { kind: "project_roots", subpath: "../escape" } },
        }],
      },
    })).toBe(false);
  });

  it("accepts an absent permissions payload and refuses a malformed or non-filesystem one", () => {
    expect(codexPermissionsStayWithinRoot(SANDBOX, SANDBOX, null)).toBe(true);
    expect(codexPermissionsStayWithinRoot(SANDBOX, SANDBOX, "nonsense")).toBe(false);
    expect(codexPermissionsStayWithinRoot(SANDBOX, SANDBOX, { network: { enabled: true } })).toBe(false);
  });
});
