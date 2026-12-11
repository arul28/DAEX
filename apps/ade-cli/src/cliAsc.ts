import { spawn } from "node:child_process";
import os from "node:os";
import { APP_STORE_CONNECT_OFF_HERE } from "../../desktop/src/shared/appStoreConnect";
import { BRAND } from "../../desktop/src/shared/brand";
import {
  ascArgsNeedNoKey,
  ascChildEnv,
  ascIsolationEnv,
  readAppStoreConnectCredentialHere,
  withAscConfigDir,
  type AppStoreConnectCredentialHere,
  type AppStoreConnectVaultReader,
} from "../../desktop/src/main/services/appStoreConnect/ascProcess";
import { ensureManagedAsc } from "./services/appStoreConnect/managedAsc";
import { getMachineAccountStores } from "./services/account/machineAccountStores";
import { EncryptedFileCredentialStore } from "./services/credentials/credentialStore";
import { resolveMachineAdeLayout } from "./services/projects/machineLayout";

/**
 * `daex asc <args…>`: DAEX's own App Store Connect CLI (`asc`, pinned) with
 * the account's key, on this computer.
 *
 * The key comes straight from this computer's copy of the account vault (or
 * the key saved here while signed out): no brain round trip. A computer the
 * key is not for has no value to read, so the command stops before it
 * downloads `asc`. Each run gets the key in its environment and an empty
 * config folder that is removed afterwards; stdin, stdout, stderr and the
 * exit code are asc's own.
 */

type StoreLogger = Parameters<typeof getMachineAccountStores>[0];
const QUIET_LOGGER: StoreLogger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
const warnToStderr = (event: string, data?: Record<string, unknown>) => {
  process.stderr.write(`${BRAND.NAME}: ${event}${data ? ` ${JSON.stringify(data)}` : ""}\n`);
};

function readCredentialHere(): AppStoreConnectCredentialHere {
  // A machine whose account stores cannot open is not "not connected": say why.
  const stores = getMachineAccountStores(QUIET_LOGGER);
  // A signed-out computer holds no account items.
  const vault: AppStoreConnectVaultReader | null = stores.accountUserId() ? stores.vault : null;
  // Read only when the account has no key for this computer to use.
  const device = {
    getSync: (key: string) => new EncryptedFileCredentialStore({
      secretsDir: resolveMachineAdeLayout().secretsDir,
      credentialChangePollIntervalMs: null,
    }).getSync(key),
  };
  return readAppStoreConnectCredentialHere({ vault, device, warn: warnToStderr });
}

const NOT_CONNECTED = [
  "App Store Connect is not connected.",
  `In a ${BRAND.NAME} chat, ask the person to connect it:`,
  "  daex integrations connect appstore --reason \"<why you need it>\"",
  `Or connect it in ${BRAND.NAME} Settings › Integrations › App Store Connect.`,
].join("\n");

function signalExitCode(signal: NodeJS.Signals | null): number {
  return 128 + (signal ? os.constants.signals[signal] ?? 1 : 1);
}

/**
 * The signals to pass on to asc. Ctrl+C in a terminal already reaches asc
 * (same process group, or the shared console on Windows), so passing SIGINT
 * too would interrupt it twice, and on Windows `kill` cannot send a signal at
 * all (it ends the process). A script that signals only this process still
 * gets SIGTERM and SIGHUP through.
 */
function forwardedSignals(): NodeJS.Signals[] {
  if (process.platform === "win32") return [];
  return process.stdin.isTTY ? ["SIGTERM", "SIGHUP"] : ["SIGINT", "SIGTERM", "SIGHUP"];
}

export async function runAscCli(args: readonly string[]): Promise<{ output: string; exitCode: number }> {
  const keyless = ascArgsNeedNoKey(args);
  let here: AppStoreConnectCredentialHere | null = null;
  if (!keyless) {
    try {
      here = readCredentialHere();
    } catch (error) {
      process.stderr.write(`${BRAND.NAME} could not read this computer's account items: ${error instanceof Error ? error.message : String(error)}\n`);
      return { output: "", exitCode: 1 };
    }
  }
  if (here?.state === "missing") {
    process.stderr.write(`${NOT_CONNECTED}\n`);
    return { output: "", exitCode: 2 };
  }
  if (here?.state === "off_here") {
    process.stderr.write(`${APP_STORE_CONNECT_OFF_HERE}\nOr run this on a computer that has it.\n`);
    return { output: "", exitCode: 2 };
  }
  let lastPercent = -1;
  const binaryPath = await ensureManagedAsc({
    onProgress: (progress) => {
      const total = progress.totalBytes ?? null;
      const received = progress.receivedBytes ?? null;
      if (!total || received == null) return;
      const percent = Math.floor((received / total) * 10) * 10;
      if (percent === lastPercent) return;
      lastPercent = percent;
      process.stderr.write(`Downloading asc for ${BRAND.NAME}… ${percent}%\n`);
    },
  });
  return await withAscConfigDir(async (configPath) => {
    const env = here?.state === "ready"
      ? ascChildEnv(process.env, here.credential, configPath)
      // A keyless run still never reads a profile or keychain item of its own.
      : { ...process.env, ...ascIsolationEnv(configPath) };
    const child = spawn(binaryPath, [...args], { stdio: "inherit", env });
    const signals = forwardedSignals();
    const forward = (signal: NodeJS.Signals) => {
      if (child.exitCode === null && child.signalCode === null) child.kill(signal);
    };
    for (const signal of signals) process.on(signal, forward);
    try {
      const exitCode = await new Promise<number>((resolve) => {
        child.on("error", (error) => {
          process.stderr.write(`${BRAND.NAME} could not start asc: ${error.message}\n`);
          resolve(1);
        });
        child.on("close", (code, signal) => resolve(code ?? signalExitCode(signal)));
      });
      return { output: "", exitCode };
    } finally {
      for (const signal of signals) process.off(signal, forward);
    }
  }, warnToStderr);
}
