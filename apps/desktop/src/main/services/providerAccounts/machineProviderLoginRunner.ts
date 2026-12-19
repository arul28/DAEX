import { getMachineProviderInstanceStore } from "../../../../../ade-cli/src/services/providerInstances/providerInstanceStore";
import { recheckSignedOutLogins, reportProviderAccountAuthRestored } from "../usage/usageTrackingService";
import { noteProviderLoginChanged } from "../ai/providerLoginChanged";
import { restartProviderRuntimesWhenIdle } from "../providerLogins/providerLoginHooks";
import { createProviderLoginRunner, type ProviderLoginRunner } from "./providerLoginRunner";

let runner: ProviderLoginRunner | null = null;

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
    verify: async (instance, exitCode) => {
      const store = getMachineProviderInstanceStore();
      // Read the saved login now (it may carry a stale signed-out mark), then
      // the config home's identity, which is what `signedIn` is built from.
      await recheckSignedOutLogins({ provider: instance.provider, instanceId: instance.id, afterLogin: true }).catch(() => []);
      await store.refreshAccounts(instance.provider);
      // A refused Codex login still has an email on disk. Only a successful
      // sign-in may clear its mark before the next model or quota read.
      if (instance.provider === "codex" && exitCode === 0 && store.get(instance.id)?.loginBroken) {
        reportProviderAccountAuthRestored("codex", instance.id);
      }
      const verified = store.get(instance.id);
      // A new login may be another account: every cached answer about this
      // provider's sign-in is stale now.
      if (verified?.signedIn) {
        noteProviderLoginChanged(instance.provider);
        restartProviderRuntimesWhenIdle(instance.provider, { instanceIds: [instance.id] });
      }
      return verified;
    },
  });
  // A sign-in still open when the process ends would leave its CLI running.
  // The desktop app and the headless runtime both exit through here.
  const created = runner;
  process.once("exit", () => created.disposeAll());
  return runner;
}
