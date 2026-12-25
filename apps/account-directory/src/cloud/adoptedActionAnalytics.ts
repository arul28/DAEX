import {
  captureCloudAction,
  type CloudActionOrigin,
  type CloudSnapshotMode,
  type CloudWaitUntil,
} from "./analytics";
import { CLOUD_REPO_SNAPSHOT_METADATA, type CloudInstance, type CloudPlanId } from "./contract";
import { cloudSizeFor, tierOf } from "./plans";
import {
  REPO_SNAPSHOTS_SETTING_KEY,
  isCompAccount,
  isRepoSnapshotsEnvEnabled,
  isRepoSnapshotsSettingEnabled,
  logCloud,
  planIdOf,
  type AccountRow,
  type CloudEnv,
  type ComputerRow,
} from "./store";

export type AdoptedComputerRow = Pick<
  ComputerRow,
  "user_id" | "request_id" | "type" | "os" | "cpu" | "memory_gb" | "moving_from"
>;

type AccountPlanRow = Pick<AccountRow, "plan" | "paid_plan" | "stripe_status" | "comp_plan">;
type LaunchKindRow = { kind: string | null; project_origin: string | null };
type SettingValueRow = { value?: string | null };

/** An agent's create or copy carries the chat that asked, or the agent that made it; a person's doesn't. */
export function computerActionOriginOf(metadata: Record<string, string>): CloudActionOrigin {
  return metadata.ade_made_by_chat || metadata.ade_made_by_agent ? "agent" : "person";
}

/** Classifies `cloud_snapshot` on `ade_cloud_action` (`action: "create"`). */
export function cloudSnapshotModeOf(args: {
  usedSnapshot: boolean;
  snapshotEligible: boolean;
  isMac: boolean;
}): CloudSnapshotMode {
  if (args.usedSnapshot) return "warm";
  if (args.snapshotEligible) return "cold_queued";
  return args.isMac ? "none" : "cold";
}

function firstBatchRow<T>(result: D1Result<unknown> | undefined): T | null {
  return (result?.results?.[0] as T | undefined) ?? null;
}

/**
 * Records `ade_cloud_action` (`create` | `move` | `copy`) when a pending
 * reservation is adopted outside the synchronous create/fork completion path
 * (for example after a Cloudflare 524 origin timeout, a dropped client request,
 * a list read, or the minute cron tick). Callers must invoke this ONLY when
 * `adoptionStatements`'s row transition returned `changes === 1`, guaranteeing
 * exactly-once capture across concurrent adoption paths.
 */
export async function captureAdoptedComputerAction(
  env: CloudEnv,
  waitUntil: CloudWaitUntil,
  args: {
    row: AdoptedComputerRow;
    instance: Pick<CloudInstance, "id" | "metadata" | "os">;
    now: number;
  },
): Promise<void> {
  if (!env.POSTHOG_PROJECT_TOKEN?.trim()) return;
  const { row, instance, now } = args;
  const action = row.moving_from != null
    ? "move"
    : instance.metadata.ade_copied_from
      ? "copy"
      : "create";
  const size = cloudSizeFor(row.type, row.cpu, row.memory_gb);
  const tier = size ? tierOf(size) : "other";
  const origin = computerActionOriginOf(instance.metadata);
  const isMac = row.type === "mac" || row.os === "mac" || instance.os === "mac";
  const usedSnapshot = instance.metadata[CLOUD_REPO_SNAPSHOT_METADATA] === "1";
  const needsSnapshotEligibilityRead = action === "create"
    && !usedSnapshot
    && !isMac
    && (row.type === "default" || row.type === "vm")
    && isRepoSnapshotsEnvEnabled(env)
    && Boolean(row.request_id);

  try {
    let account: AccountPlanRow | null = null;
    let snapshotEligible = false;
    const accountQuery = env.DB.prepare("select plan, paid_plan, stripe_status, comp_plan from cloud_accounts where user_id = ?")
      .bind(row.user_id);

    if (needsSnapshotEligibilityRead) {
      const [accountRes, launchRes, settingRes] = await env.DB.batch([
        accountQuery,
        env.DB.prepare("select kind, project_origin from cloud_launches where launch_id = ? and user_id = ?")
          .bind(row.request_id, row.user_id),
        env.DB.prepare("select value from cloud_settings where key = ?").bind(REPO_SNAPSHOTS_SETTING_KEY),
      ]);
      account = firstBatchRow<AccountPlanRow>(accountRes);
      const launch = firstBatchRow<LaunchKindRow>(launchRes);
      const setting = firstBatchRow<SettingValueRow>(settingRes);
      const launchEligible = launch != null && (
        launch.kind === "chat"
        || launch.kind === "lane"
        || (launch.kind === "runner" && launch.project_origin != null)
      );
      snapshotEligible = isRepoSnapshotsSettingEnabled(setting?.value) && launchEligible;
    } else {
      account = await accountQuery.first<AccountPlanRow>();
    }

    const plan: CloudPlanId = account ? planIdOf(account) : "free";
    const comp = account ? isCompAccount(account) : false;
    const cloudSnapshot = action === "create"
      ? cloudSnapshotModeOf({ usedSnapshot, snapshotEligible, isMac })
      : undefined;

    captureCloudAction(
      env,
      waitUntil,
      row.user_id,
      {
        action,
        plan,
        ...(comp ? { comp: true } : {}),
        origin,
        tier,
        ...(cloudSnapshot ? { cloudSnapshot } : {}),
      },
      row.request_id || instance.id,
      now,
    );
  } catch (error) {
    logCloud("cloud.adopted_action_analytics_failed", {
      message: error instanceof Error ? error.name : "unknown",
    });
  }
}
