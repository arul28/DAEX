import { baseClaudeLoginHome } from "../shared/providerConfigHomes";
import { pathsEqual } from "../shared/pathCompare";
import { getMachineProviderInstanceStore } from "../../../../../ade-cli/src/services/providerInstances/providerInstanceStore";
import { clearAfterLoginRead, recheckSignedOutLogins, reportProviderAccountAuthRestored } from "../usage/usageTrackingService";
import { readNativeCodexAccount } from "../usage/providerAccountIdentity";
import { probeSavedCodexLogin } from "../ai/providerConnectionStatus";
import { probeClaudeKeychainLogin, readClaudeFileLogin } from "../ai/providerCredentialSources";
import { noteProviderLoginChanged } from "../ai/providerLoginChanged";
import { createProviderLoginRunner, type ProviderLoginRunner } from "./providerLoginRunner";

let runner: ProviderLoginRunner | null = null;

export function claudeTerminalConfigHome(id?: string | null): string | undefined {
  if (id == null || id === "claude") return baseClaudeLoginHome();
  const instance = getMachineProviderInstanceStore().get(id);
  if (!instance || instance.provider !== "claude" || instance.id !== id) {
    throw new Error("This Claude account is no longer available.");
  }
  return instance.configHome;
}

export function codexTerminalConfigHome(id?: string | null): string {
  const store = getMachineProviderInstanceStore();
  if (id == null) return store.getDefault("codex").configHome;
  const instance = store.get(id);
  if (!instance || instance.provider !== "codex" || instance.id !== id) {
    throw new Error("This Codex account is no longer available.");
  }
  return instance.configHome;
}

/** A mirrored answer is only a notification. Verify this account on the
 * child computer, without accepting an ambient API key or prompting Keychain. */
export async function requireSavedClaudeLogin(id?: string | null): Promise<void> {
  const configHome = claudeTerminalConfigHome(id);
  if (await readClaudeFileLogin(configHome)) return;
  if (process.platform === "darwin" && await probeClaudeKeychainLogin(configHome, { bypassCache: true }) === "present") return;
  throw new Error("Claude hasn’t confirmed sign-in yet.");
}

/** Verify a saved ChatGPT/Codex sign-in on that home without accepting an
 * ambient OPENAI_API_KEY or prompting macOS Keychain. */
export async function requireSavedCodexLogin(id?: string | null): Promise<void> {
  const configHome = codexTerminalConfigHome(id);
  const probe = await probeSavedCodexLogin({ CODEX_HOME: configHome }, { fresh: true });
  if (probe === "absent") throw new Error("Codex hasn’t confirmed sign-in yet.");
  const account = await readNativeCodexAccount(configHome).catch(() => null);
  if (account?.type === "chatgpt") return;
  throw new Error("Codex hasn’t confirmed sign-in yet.");
}

export async function refreshClaudeTerminalLogin(configHome?: string): Promise<void> {
  const store = getMachineProviderInstanceStore();
  const instanceId = configHome && configHome !== baseClaudeLoginHome() ? store.list("claude").find(item => item.configHome === configHome)?.id : "claude";
  if (!instanceId) return;
  await recheckSignedOutLogins({ provider: "claude", instanceId, afterLogin: true }).catch(() => []);
  await store.refreshAccounts("claude");
  noteProviderLoginChanged("claude", { restart: { instanceIds: [instanceId] } });
}

export async function refreshCodexTerminalLogin(configHome?: string): Promise<void> {
  const store = getMachineProviderInstanceStore();
  const matched = configHome
    ? store.list("codex").find(item => pathsEqual(item.configHome, configHome))
    : store.getDefault("codex");
  const base = store.get("codex");
  const instanceId = matched?.id ?? (configHome && base && pathsEqual(configHome, base.configHome) ? "codex" : undefined);
  if (!instanceId) return;
  await recheckSignedOutLogins({ provider: "codex", instanceId, afterLogin: true }).catch(() => []);
  await store.refreshAccounts("codex", instanceId);
  reportProviderAccountAuthRestored("codex", instanceId);
  noteProviderLoginChanged("codex", { restart: { instanceIds: [instanceId] } });
}

/**
 * The one login runner for this machine's provider accounts, shared by the
 * local IPC handlers and the `provider_instances` actions a pinned Settings
 * page calls, so a sign-in started through one is readable through the other.
 */
export function getMachineProviderLoginRunner(): ProviderLoginRunner {
  if (runner) return runner;
  runner = createProviderLoginRunner({
    getInstance: (id) => getMachineProviderInstanceStore().get(id),
    loginCommand: (id) => getMachineProviderInstanceStore().loginCommand(id),
    onVerificationFailed: clearAfterLoginRead,
    verify: async (instance, exitCode) => {
      const store = getMachineProviderInstanceStore();
      // Read the saved login now (it may carry a stale signed-out mark), then
      // the config home's identity, which is what `signedIn` is built from.
      await recheckSignedOutLogins({ provider: instance.provider, instanceId: instance.id, afterLogin: true }).catch(() => []);
      await store.refreshAccounts(instance.provider, instance.provider === "codex" ? instance.id : undefined);
      // A refused Codex login still has an email on disk. Only a successful
      // sign-in may clear its mark before the next model or quota read.
      if (instance.provider === "codex" && exitCode === 0 && store.get(instance.id)?.loginBroken) {
        reportProviderAccountAuthRestored("codex", instance.id);
      }
      return store.get(instance.id);
    },
    // A new login may be another account: drop cached answers and schedule idle
    // runtime restarts only once the runner actually accepts the sign-in.
    onSucceeded: (verified) => {
      noteProviderLoginChanged(verified.provider, { restart: { instanceIds: [verified.id] } });
    },
  });
  // A sign-in still open when the process ends would leave its CLI running.
  // The desktop app and the headless runtime both exit through here.
  const created = runner;
  process.once("exit", () => created.disposeAll());
  return runner;
}
