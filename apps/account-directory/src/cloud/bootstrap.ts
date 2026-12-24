import { buildAccountMachineListPayload, cloudComputerTruthFromRows } from "../directory";
import { buildAccountState } from "./accountState";
import type { CloudBootstrapResponse, CloudInstance, CloudUpstreamCredits } from "./contract";
import { ACCOUNT_SNAPSHOT_STATEMENT_COUNT, accountSnapshotStatements, accountWithUnsettledPhones, parseAccountSnapshot } from "./credits";
import { settledSpendMapOf, settledSpendStatement } from "./diskUsage";
import { jsonWithEtag } from "./http";
import { macReaches } from "./macSwitch";
import { CloudProviderError } from "./provider";
import { readCloudSettings, type CloudSettings } from "./settings";
import { liveUsedMilli, loadAccount, reportCloudFailure, withBotLinks, type AccountRow, type CloudEnv, type ComputerRow } from "./store";

export type BootstrapInstancesLoader = (preloaded: {
  shownWithSpend: { rows: ComputerRow[]; settled: Map<string, number> | null };
  settings: CloudSettings | undefined;
  macShown: boolean;
}) => Promise<{ data: CloudInstance[] }>;

/**
 * Shared atomic snapshot for `GET /cloud/bootstrap`: loads `cloud_accounts`,
 * live `cloud_computers`, live credit `cloud_phones`, per-computer settled
 * spend, and `cloud_settings` in ONE D1 batch (reusing the canonical queries
 * from `credits.ts` and `diskUsage.ts`) so `buildAccountMachineListPayload`,
 * `buildAccountState`, and `buildInstancesPayload` never re-query
 * `cloud_computers` or `cloud_settings`.
 */
async function loadBootstrapCloudSnapshot(
  env: CloudEnv,
  userId: string,
  now: number,
  options: { account?: AccountRow; includeSpend: boolean },
) {
  const initialAccount = options.account ?? await loadAccount(env, userId, now);
  const statements: D1PreparedStatement[] = [...accountSnapshotStatements(env.DB, userId)];
  if (options.includeSpend) {
    statements.push(settledSpendStatement(env.DB, userId));
  }
  const [batchResults, settings] = await Promise.all([
    env.DB.batch(statements).catch((error: unknown) => {
      reportCloudFailure(
        options.includeSpend ? "cloud.instance_spend_read_failed" : "cloud.bootstrap_snapshot_batch_failed",
        { userId, message: error instanceof Error ? error.message : "unknown" },
      );
      return null;
    }),
    readCloudSettings(env).catch(() => undefined),
  ]);
  // Always pair the response's account fields with the exact same `cloud_accounts`
  // row from which `liveUsedMilli` was computed in the atomic batch.
  let account: AccountRow = initialAccount;
  let liveComputers: ComputerRow[];
  let liveUsed: number;
  let upstreamCredits: CloudUpstreamCredits | null = null;
  let settled: Map<string, number> | null = null;
  if (batchResults) {
    const parsed = parseAccountSnapshot(batchResults, now);
    if (parsed.account) account = parsed.account;
    liveComputers = parsed.computers;
    liveUsed = parsed.liveUsedMilli ?? liveUsedMilli(account, [], now);
    upstreamCredits = parsed.upstreamCredits;
    if (options.includeSpend) {
      settled = settledSpendMapOf(batchResults[ACCOUNT_SNAPSHOT_STATEMENT_COUNT]);
    }
  } else {
    const fallback = await accountWithUnsettledPhones(env, userId, now);
    if (fallback.account) account = fallback.account;
    liveComputers = fallback.computers;
    liveUsed = fallback.liveUsedMilli ?? liveUsedMilli(account, [], now);
    upstreamCredits = fallback.upstreamCredits;
  }
  const shownRaw = liveComputers.filter((computer) => computer.mac_delete_after_save_at == null);
  const [shownComputers, macShown] = await Promise.all([
    withBotLinks(env, shownRaw),
    macReaches(env, userId, settings).catch((error: unknown) => {
      reportCloudFailure("cloud.mac_switch_read_failed", { message: error instanceof Error ? error.message : "unknown" });
      return false;
    }),
  ]);
  return {
    account,
    shownComputers,
    liveUsedMilli: liveUsed,
    upstreamCredits,
    settled,
    settings,
    macShown,
    cloudTruth: cloudComputerTruthFromRows(liveComputers),
  };
}

/**
 * Unified `GET /cloud/bootstrap` handler for both normal and blocked accounts.
 * Shallow-clones `shownComputers` before passing to `loadInstances` so any
 * in-place metadata backfill in `buildInstancesPayload` cannot race with
 * concurrent `buildAccountState` reads.
 */
export async function handleCloudBootstrap(args: {
  request: Request;
  env: CloudEnv;
  userId: string;
  now: number;
  blocked: boolean;
  preloadedAccount?: AccountRow;
  loadInstances?: BootstrapInstancesLoader;
}): Promise<Response> {
  const { request, env, userId, now, blocked, preloadedAccount, loadInstances } = args;
  const shared = await loadBootstrapCloudSnapshot(env, userId, now, {
    account: preloadedAccount,
    includeSpend: Boolean(!blocked && loadInstances),
  });
  const [machines, accountState, instancesResult] = await Promise.all([
    buildAccountMachineListPayload(env, userId, now, { cloudTruth: shared.cloudTruth }),
    buildAccountState(env, userId, now, request, {
      account: shared.account,
      snapshot: { shownComputers: shared.shownComputers, liveUsedMilli: shared.liveUsedMilli, upstreamCredits: shared.upstreamCredits },
      settings: shared.settings,
      macShown: shared.macShown,
    }),
    !blocked && loadInstances
      ? loadInstances({
          shownWithSpend: {
            rows: shared.shownComputers.map((row) => ({ ...row })),
            settled: shared.settled,
          },
          settings: shared.settings,
          macShown: shared.macShown,
        })
          .then((value) => ({ ok: true as const, value }))
          .catch((error: unknown) => {
            if (error instanceof CloudProviderError) {
              if (error.status === 401 || error.status === 403 || error.status >= 500 || error.status === 0) {
                reportCloudFailure("cloud.provider_call_failed", { code: error.code, status: error.status, route: "bootstrap" });
              }
            } else {
              reportCloudFailure("cloud.bootstrap_instances_failed", {
                userId,
                message: error instanceof Error ? error.message : "unknown",
              });
            }
            return { ok: false as const, value: null };
          })
      : Promise.resolve({ ok: true as const, value: null }),
  ]);
  const payload = {
    machines,
    account: blocked ? { ...accountState, blocked: true } : accountState,
    instances: instancesResult.value,
    ...(!instancesResult.ok ? { instancesError: true as const } : {}),
  } satisfies CloudBootstrapResponse;
  return await jsonWithEtag(request, payload);
}
