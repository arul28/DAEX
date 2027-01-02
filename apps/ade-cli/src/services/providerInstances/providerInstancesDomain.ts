import { normalizeCompactionSettings } from "../../../../desktop/src/shared/compactionSettings";
import { refreshProviderPlan } from "../../../../desktop/src/main/services/adeCloud/providerPlanSwitch";
import { PLAN_PROVIDERS } from "../../../../desktop/src/shared/providerPlans";
import { isProviderInstanceProvider } from "../../../../desktop/src/shared/types/providerInstances";
import { getMachineProviderLoginRunner } from "../../../../desktop/src/main/services/providerAccounts/machineProviderLoginRunner";
import { refreshProviderAccounts } from "../../../../desktop/src/main/services/providerAccounts/refreshProviderAccounts";
import { removeProviderAccount, signOutProviderAccount } from "../../../../desktop/src/main/services/providerAccounts/signOutProviderAccount";
import { isClaudePromptCacheTtl } from "../../../../desktop/src/shared/claudePromptCache";
import type { AdeRuntime } from "../../bootstrap";
import { getMachineProviderInstanceStore } from "./providerInstanceStore";
import { buildUsageLimitsReport } from "../../../../desktop/src/shared/usageLimitsReport";
import { captureProviderAccountSettingsChange, providerAccountAnalyticsCapture } from "../../../../desktop/src/main/services/analytics/featureProductAnalytics";
import { isRecord } from "../../../../desktop/src/main/services/shared/utils";

export { resolveChatInstanceId } from "./providerInstanceStore";

export function buildProviderInstancesDomainService(
  runtime: Pick<AdeRuntime, "productAnalyticsService" | "usageTrackingService">
    & Partial<Pick<AdeRuntime, "aiIntegrationService" | "logger">>,
): Record<string, unknown> {
  // Machine-local by nature: the registry names directories on THIS machine, so
  // the store is reached through its own ADE-home accessor rather than through
  // the runtime graph. The runtime is used only for the brain-owned analytics
  // sink; every machine still has at least its own default account.
  const store = getMachineProviderInstanceStore();
  const capture = providerAccountAnalyticsCapture(runtime.productAnalyticsService, "api");
  const withAccountUsage = (instances: ReturnType<typeof store.list>) => {
    const usage = runtime.usageTrackingService;
    if (!usage) return instances;

    const report = buildUsageLimitsReport(usage.getUsageSnapshot(), { nowMs: Date.now() });
    const byInstanceId = new Map<string, (typeof report.accounts)[number]>();
    for (const account of report.accounts) {
      if (account.instanceId) byInstanceId.set(account.instanceId, account);
    }

    return instances.map((instance) => {
      const account = byInstanceId.get(instance.id);
      if (!account) return instance;
      return {
        ...instance,
        usage: {
          state: account.state,
          readAt: account.readAt,
          note: account.note,
          windows: account.windows.map((window) => ({
            type: window.type,
            label: window.label,
            percentLeft: window.percentLeft,
            resetsAt: window.resetsAt,
            ...(window.unlimited === true ? { unlimited: true as const } : {}),
            ...(typeof window.countLeft === "number" ? { countLeft: window.countLeft } : {}),
            ...(typeof window.countTotal === "number" ? { countTotal: window.countTotal } : {}),
          })),
        },
      };
    });
  };
  // The registry file caches each account's email and plan from its last
  // refresh. A brain that has never refreshed would list every account as
  // "not signed in" until something else asked, which is what the Accounts
  // panel shows on first open. Refresh once per process on the first list;
  // later lists stay synchronous reads and explicit refreshes stay explicit.
  let accountsRefreshedOnce = false;
  return {
    async list(args: unknown) {
      const provider = isRecord(args) && isProviderInstanceProvider(args.provider) ? args.provider : undefined;
      if (!accountsRefreshedOnce) {
        accountsRefreshedOnce = true;
        await store.refreshAccounts().catch(() => {
          // A failed identity read must not hide the accounts themselves; the
          // list below still returns them, marked not signed in.
        });
      }
      // A sign-in saved or removed elsewhere shows in this Cloud computer's list. One read covers
      // both providers and is kept for 30 seconds; await each provider's apply pass before listing.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const targets = provider ? [provider] : [...PLAN_PROVIDERS];
      await Promise.race([
        Promise.all(targets.map((target) => refreshProviderPlan(target))),
        new Promise((resolve) => { timer = setTimeout(resolve, 2_500); }),
      ]).finally(() => clearTimeout(timer));
      return { instances: withAccountUsage(store.list(provider)) };
    },
    create(args: unknown) {
      const input = isRecord(args) ? args : {};
      const result = store.create({
        provider: input.provider,
        label: input.label,
        accentColor: input.accentColor,
      });
      capture("account_created", "completed", result.instance.provider);
      return result;
    },
    async remove(args: unknown) {
      const id = String((isRecord(args) ? args.id : "") ?? "");
      const provider = store.get(id)?.provider;
      const result = await removeProviderAccount(id);
      capture("account_removed", "completed", provider);
      return result;
    },
    async signOut(args: unknown) {
      const id = String((isRecord(args) ? args.id : "") ?? "");
      const instance = await signOutProviderAccount(id, runtime.usageTrackingService);
      capture("account_signed_out", "completed", instance?.provider);
      return { instance };
    },
    rename(args: unknown) {
      const input = isRecord(args) ? args : {};
      return { instance: store.rename(String(input.id ?? ""), input.label) };
    },
    setDefault(args: unknown) {
      const instance = store.setDefault(String((isRecord(args) ? args.id : "") ?? ""));
      capture("default_selected", "completed", instance.provider);
      return { instance };
    },
    loginStart(args: unknown) {
      return {
        login: getMachineProviderLoginRunner().start(String((isRecord(args) ? args.id : "") ?? ""), {
          deviceAuth: isRecord(args) && args.deviceAuth === true,
        }),
      };
    },
    loginStatus(args: unknown) {
      // A sign-in that succeeded already dropped that provider's cached
      // answers, the signed-out mark a failed turn left included (the
      // runner's `verify`), so the next send is not refused.
      const login = getMachineProviderLoginRunner().status(String((isRecord(args) ? args.loginId : "") ?? ""));
      return { login };
    },
    loginSubmitCode(args: unknown) {
      const input = isRecord(args) ? args : {};
      return { login: getMachineProviderLoginRunner().submitCode(String(input.loginId ?? ""), String(input.code ?? "")) };
    },
    loginCancel(args: unknown) {
      return { login: getMachineProviderLoginRunner().cancel(String((isRecord(args) ? args.loginId : "") ?? "")) };
    },
    dismissReplaced(args: unknown) {
      return { instance: store.dismissReplaced(String((isRecord(args) ? args.id : "") ?? "")) };
    },
    async removeOwnLogin(args: unknown) {
      const input = isRecord(args) ? args : {};
      const result = await store.removeOwnLogin({ provider: input.provider, email: input.email });
      capture("own_login_removed", "completed", input.provider);
      return result;
    },
    async restoreOwnLogin(args: unknown) {
      const provider = isRecord(args) ? args.provider : undefined;
      const instances = await store.restoreOwnLogin({ provider });
      capture("own_login_restored", "completed", provider);
      return { instances };
    },
    setAccent(args: unknown) {
      const input = isRecord(args) ? args : {};
      const accent = input.accentColor;
      return {
        instance: store.setAccent(
          String(input.id ?? ""),
          typeof accent === "string" ? accent : null,
        ),
      };
    },
    getSettings(args: unknown) {
      const provider = isRecord(args) ? args.provider : undefined;
      if (!isProviderInstanceProvider(provider)) {
        throw new Error('A provider is required: "claude" or "codex".');
      }
      return { settings: store.getProviderSettings(provider) };
    },
    setSettings(args: unknown) {
      const input = isRecord(args) ? args : {};
      if (!isProviderInstanceProvider(input.provider)) {
        throw new Error('A provider is required: "claude" or "codex".');
      }
      const requestedSettings = isRecord(input.settings) ? input.settings : {};
      const settings = store.setProviderSettings(input.provider, {
        ...(typeof requestedSettings.nickname === "string" || requestedSettings.nickname === null ? { nickname: requestedSettings.nickname } : {}),
        ...(Object.hasOwn(requestedSettings, "compaction") ? { compaction: requestedSettings.compaction === null ? null : normalizeCompactionSettings(requestedSettings.compaction) } : {}),
        ...(Object.hasOwn(requestedSettings, "subagentPromptCacheTtl") ? { subagentPromptCacheTtl: requestedSettings.subagentPromptCacheTtl === "1h" ? "1h" as const : null } : {}),
        ...(Object.hasOwn(requestedSettings, "mainPromptCacheTtl") ? { mainPromptCacheTtl: isClaudePromptCacheTtl(requestedSettings.mainPromptCacheTtl) ? requestedSettings.mainPromptCacheTtl : null } : {}),
        ...(Object.hasOwn(requestedSettings, "onExtraUsage") ? { onExtraUsage: requestedSettings.onExtraUsage === "stop" ? "stop" as const : null } : {}),
        ...(typeof requestedSettings.preferApiKey === "boolean" ? { preferApiKey: requestedSettings.preferApiKey } : {}),
        ...(typeof requestedSettings.smartBalance === "boolean" ? { smartBalance: requestedSettings.smartBalance } : {}),
        ...(typeof requestedSettings.autoStartWindows === "boolean"
          ? { autoStartWindows: requestedSettings.autoStartWindows }
          : {}),
      }, typeof input.instanceId === "string" ? input.instanceId : undefined);
      captureProviderAccountSettingsChange(capture, {
        settings: requestedSettings,
        provider: input.provider,
        instanceId: typeof input.instanceId === "string" ? input.instanceId : undefined,
      });
      return { settings };
    },
    loginCommand(args: unknown) {
      return { loginCommand: store.loginCommand(String((isRecord(args) ? args.id : "") ?? "")) };
    },
    async refresh(args: unknown) {
      const provider = isRecord(args) && isProviderInstanceProvider(args.provider) ? args.provider : undefined;
      const instanceId = isRecord(args) && typeof args.instanceId === "string" ? args.instanceId : undefined;
      return {
        instances: withAccountUsage(
          await refreshProviderAccounts({ provider, instanceId }, runtime.usageTrackingService),
        ),
      };
    },
  } as Record<string, unknown>;
}
