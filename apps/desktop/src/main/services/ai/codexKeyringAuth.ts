import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseProviderConfigToml } from "../shared/kimiCodeLogin";
import { runReapedCommand } from "../shared/runReapedCommand";
import { windowsPowerShellCommand } from "../shared/processExecution";

const SERVICE = "Codex Auth";
type LoginPresence = "present" | "absent" | "unreadable";
const cache = new Map<string, { value: LoginPresence; until: number }>();
const inFlight = new Map<string, Promise<LoginPresence>>();

/** Mirrors codex-rs login/src/auth/storage.rs for the canonical CODEX_HOME. */
export function codexKeyringAccount(codexHome: string): string {
  let canonical = codexHome;
  try {
    canonical = fs.realpathSync.native(codexHome);
  } catch {
    // Codex hashes the path as given when it cannot canonicalize it.
  }
  return `cli|${createHash("sha256").update(canonical).digest("hex").slice(0, 16)}`;
}

const WINDOWS_CRED_EXISTS = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public static class AdeCred {
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CredRead(string target, int type, int flags, out IntPtr cred);
  [DllImport("advapi32.dll")] private static extern void CredFree(IntPtr cred);
  public static bool Exists(string target) {
    IntPtr p;
    if (CredRead(target, 1, 0, out p)) { CredFree(p); return true; }
    int error = Marshal.GetLastWin32Error();
    if (error == 1168) return false; // ERROR_NOT_FOUND
    throw new System.ComponentModel.Win32Exception(error);
  }
}
'@
[Console]::Out.Write([int][AdeCred]::Exists($env:ADE_CODEX_CRED_TARGET))
`;

export type CodexCredentialsStore = "keyring" | "auto" | "file";

/**
 * Read `cli_auth_credentials_store` from `<codexHome>/config.toml`.
 * Returns `null` when absent, unreadable, or unrecognized.
 */
export function codexCredentialsStore(codexHome: string): CodexCredentialsStore | null {
  try {
    const config = fs.readFileSync(path.join(codexHome, "config.toml"), "utf8");
    try {
      const store = parseProviderConfigToml(config).cli_auth_credentials_store;
      return store === "keyring" || store === "auto" || store === "file" ? store : null;
    } catch {
      // The lightweight parser may not recognize unrelated Codex settings.
      const match = /^\s*["']?cli_auth_credentials_store["']?\s*=\s*["'](keyring|auto|file)["']/m.exec(config);
      return (match?.[1] as CodexCredentialsStore | undefined) ?? null;
    }
  } catch {
    return null;
  }
}

/**
 * Whether Codex checks the OS keyring first for this CODEX_HOME rather
 * than `auth.json` (`cli_auth_credentials_store = "keyring"` or `"auto"`).
 */
export function codexLoginInKeyring(codexHome: string): boolean {
  const store = codexCredentialsStore(codexHome);
  return store === "auto" || store === "keyring";
}

/** Check for a saved item without starting Codex. Cache only the verdict, briefly for sign-in polling. */
export async function probeCodexKeyringLogin(
  codexHome: string,
  options: { platform?: NodeJS.Platform; fresh?: boolean } = {},
): Promise<LoginPresence> {
  const platform = options.platform ?? process.platform;
  const account = codexKeyringAccount(codexHome);
  const key = `${platform}:${account}`;
  const pending = inFlight.get(key);
  if (pending) return pending;
  const cached = cache.get(key);
  if (!options.fresh && cached && cached.until > Date.now()) return cached.value;
  const probe = probeItem(account, platform)
    .catch((): LoginPresence => "unreadable")
    .then((value) => {
      cache.set(key, { value, until: Date.now() + 2_000 });
      return value;
    })
    .finally(() => inFlight.delete(key));
  inFlight.set(key, probe);
  return probe;
}

async function probeItem(account: string, platform: NodeJS.Platform): Promise<LoginPresence> {
  if (platform === "darwin") {
    // Attributes only. Requesting the password would trigger a Keychain access prompt.
    const { exitCode } = await runReapedCommand("/usr/bin/security", [
      "find-generic-password", "-s", SERVICE, "-a", account,
    ], { timeoutMs: 3_000 });
    return exitCode === 0 ? "present" : exitCode === 44 ? "absent" : "unreadable";
  }
  if (platform === "win32") {
    const { exitCode, stdout } = await runReapedCommand(windowsPowerShellCommand(platform), [
      "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", WINDOWS_CRED_EXISTS,
    ], { timeoutMs: 15_000, env: { ...process.env, ADE_CODEX_CRED_TARGET: `${account}.${SERVICE}` } });
    if (exitCode !== 0) return "unreadable";
    const answer = stdout.trim();
    return answer === "1" ? "present" : answer === "0" ? "absent" : "unreadable";
  }
  if (platform !== "linux") return "unreadable";

  // secret-tool writes the secret to stdout. Drain it without buffering or decoding it.
  return new Promise<LoginPresence>((resolve) => {
    const child = spawn("secret-tool", ["lookup", "service", SERVICE, "username", account], {
      stdio: ["ignore", "pipe", "ignore"], windowsHide: true, timeout: 5_000, killSignal: "SIGKILL",
    });
    let nonEmpty = false;
    child.stdout.on("data", (chunk: Buffer) => {
      nonEmpty ||= chunk.some((byte) => byte > 32);
    });
    child.stdout.once("error", () => resolve("unreadable"));
    child.once("error", () => resolve("unreadable"));
    child.once("close", (code) => {
      if (child.killed || (code !== 0 && code !== 1)) return resolve("unreadable");
      resolve(code === 0 && nonEmpty ? "present" : "absent");
    });
  });
}
