import {
  captureCloudAction,
  type CloudActionOrigin,
  type CloudSnapshotMode,
  type CloudWaitUntil,
} from "./analytics";
import { CLOUD_REPO_SNAPSHOT_METADATA, type CloudInstance, type CloudPlanId } from "./contract";
import { cloudSizeFor, tierOf } from "./plans";
import { isCompAccount, logCloud, planIdOf, type AccountRow, type CloudEnv, type ComputerRow } from "./store";

export type AdoptedComputerRow = Pick<
  ComputerRow,
  "user_id" | "request_id" | "type" | "cpu" | "memory_gb" | "moving_from" | "created_at"
>;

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
    planFacts?: { plan: CloudPlanId; comp: boolean };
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
  const origin: CloudActionOrigin = instance.metadata.ade_made_by_chat || instance.metadata.ade_made_by_agent
    ? "agent"
    : "person";
  const isMac = row.type === "mac" || instance.os === "mac";
  const usedSnapshot = instance.metadata[CLOUD_REPO_SNAPSHOT_METADATA] === "1";
  const needsSnapshotEligibilityRead = action === "create"
    && !usedSnapshot
    && !isMac
    && (row.type === "default" || row.type === "vm")
    && env.CLOUD_REPO_SNAPSHOTS_DISABLED?.trim() !== "1"
    && Boolean(row.request_id);

  try {
    let plan: CloudPlanId = args.planFacts?.plan ?? "free";
    let comp = args.planFacts?.comp ?? false;
    let cloudSnapshot: CloudSnapshotMode | undefined;

    if (action === "create") {
      if (usedSnapshot) cloudSnapshot = "warm";
      else if (isMac) cloudSnapshot = "none";
      else cloudSnapshot = "cold";
    }

    const statements: D1PreparedStatement[] = [];
    const accountIdx = args.planFacts ? -1 : statements.length;
    if (!args.planFacts) {
      statements.push(
        env.DB.prepare("select plan, paid_plan, stripe_status, comp_plan from cloud_accounts where user_id = ?")
          .bind(row.user_id),
      );
    }
    const launchIdx = needsSnapshotEligibilityRead ? statements.length : -1;
    const settingIdx = needsSnapshotEligibilityRead ? statements.length + 1 : -1;
    if (needsSnapshotEligibilityRead) {
      statements.push(
        env.DB.prepare("select kind, project_origin from cloud_launches where launch_id = ? and user_id = ?")
          .bind(row.request_id, row.user_id),
        env.DB.prepare("select value from cloud_settings where key = 'repo_snapshots'"),
      );
    }

    if (statements.length > 0) {
      const results = await env.DB.batch(statements);
      if (accountIdx >= 0) {
        const account = (results[accountIdx]?.results?.[0] ?? null) as Pick<
          AccountRow,
          "plan" | "paid_plan" | "stripe_status" | "comp_plan"
        > | null;
        if (account) {
          plan = planIdOf(account);
          comp = isCompAccount(account);
        }
      }
      if (launchIdx >= 0 && settingIdx >= 0) {
        const launch = (results[launchIdx]?.results?.[0] ?? null) as {
          kind: string | null;
          project_origin: string | null;
        } | null;
        const setting = (results[settingIdx]?.results?.[0] ?? null) as { value?: string | null } | null;
        const settingEnabled = setting?.value?.trim().toLowerCase() !== "off";
        const launchEligible = launch != null && (
          launch.kind === "chat"
          || launch.kind === "lane"
          || (launch.kind === "runner" && launch.project_origin != null)
        );
        if (settingEnabled && launchEligible) {
          cloudSnapshot = "cold_queued";
        }
      }
    }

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
        ...(action === "create" && cloudSnapshot ? { cloudSnapshot } : {}),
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
