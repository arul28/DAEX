/**
 * Starts the brain's Claude pass reconcile (claudePassSync.ts) on the sign-in
 * sync's hooks (providerLoginHooks.ts): the end of each sync pass, the gate
 * before a Claude turn, and a part of `provider_logins.status`; and the end
 * of a pass that a chat reports (claudePassEnd.ts), checked with Claude
 * first (claudePassTokenCheck.ts). No timer of its own. `ade serve` calls it next to the sign-in sync's installer.
 *
 * On a person's own computer a Claude sign-in made here reconciles at once,
 * so a pass of the same email steps aside before the next chat starts.
 *
 * With `staticOff` (an embedded runtime, a development build, sync off) it
 * does nothing: a cloud computer then keeps today's boot token in its env.
 */

type Logger = {
  info: (event: string, data?: Record<string, unknown>) => void;
  warn: (event: string, data?: Record<string, unknown>) => void;
  debug: (event: string, data?: Record<string, unknown>) => void;
  error: (event: string, data?: Record<string, unknown>) => void;
};

export async function installClaudePassSync(args: {
  staticOff: string | null;
  adeDir: string;
  secretsDir?: string;
  logger: Logger;
}): Promise<void> {
  if (args.staticOff) return;
  const [
    hooks,
    { createClaudePassSync },
    { getMachineAccountStores },
    { getMachineProviderInstanceStore },
    { cloudComputerLaneRuleApplies },
    { noteProviderLoginChanged, onProviderLoginChanged },
    { configureClaudePassUse },
    { setClaudePassEndHandler },
    { getOrCreateLocalAccountMachineIdentity },
    { isClaudePassAccountId },
  ] = await Promise.all([
    import("../providerLogins/providerLoginHooks"),
    import("./claudePassSync"),
    import("../../../../../ade-cli/src/services/account/machineAccountStores"),
    import("../../../../../ade-cli/src/services/providerInstances/providerInstanceStore"),
    import("../adeCloud/cloudComputerLaneHold"),
    import("../ai/providerLoginChanged"),
    import("./claudePassUse"),
    import("./claudePassEnd"),
    import("../account/localMachineIdentity"),
    import("../../../shared/types/providerLogins"),
  ]);
  // Last use of each pass, from the file the brain wrote before (keys and numbers only).
  configureClaudePassUse({ adeDir: args.adeDir });
  const stores = getMachineAccountStores(args.logger);
  // Defense-in-depth: `cloudComputerLaneRuleApplies()` checks `isAdeCloudComputer()`
  // first and falls back to the Linux template marker; entrypoint supervision
  // covers Cloud Macs too. A cloud computer must never fall into
  // `reconcileOwnComputer`, which removes every cloud pass from `provider-instances.json`.
  const cloudComputer = cloudComputerLaneRuleApplies()
    || process.env.ADE_BRAIN_SUPERVISOR?.trim() === "entrypoint";
  let machineKey: string | null = null;
  const sync = createClaudePassSync({
    cloudComputer,
    adeDir: args.adeDir,
    vault: () => stores.vault,
    settings: () => stores.settings,
    store: () => getMachineProviderInstanceStore(),
    // The key the sign-in sync names this computer by (`providerLogins.cloud.claudePassMachines`).
    machineKey: () => {
      if (machineKey) return machineKey;
      try {
        machineKey = getOrCreateLocalAccountMachineIdentity(
          args.secretsDir ? { secretsDir: args.secretsDir } : undefined,
        ).machineKey?.trim() || null;
      } catch {
        // No identity yet: no pass is on for this computer until there is one.
      }
      return machineKey;
    },
    accountUserId: stores.accountUserId,
    restart: (provider, options) => hooks.restartProviderRuntimesWhenIdle(provider, options),
    noteChanged: (provider) => {
      noteProviderLoginChanged(provider, { restart: false });
      // Open windows read `claudePasses` again (an added, removed or ended pass).
      hooks.notifyProviderLoginsChanged();
    },
    logger: args.logger,
  });
  /** True while a reconcile runs: its own `noteChanged` must not start another. */
  let reconciling = false;
  const run = (label: string, work: () => unknown): void => {
    const outer = !reconciling;
    reconciling = true;
    try {
      work();
    } catch (error) {
      args.logger.warn("claude_pass.reconcile_failed", { at: label, reason: error instanceof Error ? error.name : "unknown" });
    } finally {
      if (outer) reconciling = false;
    }
  };
  const runAsync = (label: string, work: () => Promise<unknown>): void => {
    void work().catch((error: unknown) => {
      args.logger.warn("claude_pass.reconcile_failed", { at: label, reason: error instanceof Error ? error.name : "unknown" });
    });
  };
  hooks.onProviderLoginPass((info) => {
    run("pass", () => sync.reconcile({ accountUserId: info.accountUserId }));
    // An ended pass Claude still takes works again (once per ended token on this brain).
    runAsync("review", () => sync.reviewEndedPasses({ accountUserId: info.accountUserId }));
  });
  // A chat's sign-in failed on a pass: it ends only when Claude refuses the token again.
  setClaudePassEndHandler((instanceId) => runAsync("end", () => sync.endPass(instanceId)));
  // Local reads and at most one small file write: no time limit is needed.
  hooks.registerProviderLoginGate("claude", async () => run("gate", () => sync.reconcileForTurn()));
  if (!cloudComputer) {
    // A Claude sign-in made here (Settings, `claude /login`): a pass of the same
    // email steps aside now. Only a change to the logins that are not passes
    // counts, so a reconcile's own change never starts another.
    const nativeLogins = (): string => {
      try {
        return JSON.stringify(getMachineProviderInstanceStore().list("claude")
          .filter((instance) => !isClaudePassAccountId(instance.id))
          .map((instance) => [instance.id, instance.signedIn, instance.loginBroken === true, instance.account?.email?.toLowerCase() ?? null]));
      } catch {
        return "";
      }
    };
    let seenNative = nativeLogins();
    onProviderLoginChanged((provider) => {
      if (provider !== "claude" || reconciling) return;
      const next = nativeLogins();
      if (next === seenNative) return;
      seenNative = next;
      const accountUserId = stores.accountUserId();
      if (accountUserId) run("native_login", () => sync.reconcile({ accountUserId }));
    });
  }
  hooks.registerProviderLoginStatusPart(({ provider }) => {
    if (provider && provider !== "claude") return {};
    const entries = sync.statusEntries();
    return entries ? { claudePasses: entries } : {};
  });
  // Pick up passes already in the local vault cache (e.g. after a restart or update).
  const initialAccountUserId = stores.accountUserId();
  if (initialAccountUserId) run("install", () => sync.reconcile({ accountUserId: initialAccountUserId }));
}
