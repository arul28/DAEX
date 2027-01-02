import React, { useMemo } from "react";
import { Cloud } from "@phosphor-icons/react";
import { hasCloudAccountHours, type CloudAccountState } from "../../../shared/adeCloud";
import type { CloudLaneMachine } from "../../../shared/cloudLaneLaunch";
import { BRAND } from "../../../shared/brand";
import { cloudUnitWords } from "../../../shared/cloudUnitWords";
import { isAdeAvailable } from "../../lib/adeAvailability";
import { useAdeCloudEnabled } from "../../state/cloudAccess";
import { useCloudAccount } from "../../state/cloudAccountStore";
import { navigateToAppTarget } from "../../lib/openExternal";
import { useCloudMachines } from "../remoteTargets/useCloudMachines";
import { dashLanes } from "../settings/cloudDashboard/cloudDashboardModel";
import { laneCharged } from "../settings/cloudDashboard/cloudUse";
import { useCloudUseGroups } from "../settings/cloudDashboard/useCloudUsers";
import { StatusChip } from "../ui/notice/StatusChip";

/**
 * What a Lead's DAEX Cloud computers cost now, on its chat's status row. Built
 * from the lists the window already keeps, with no poll of its own: it is as
 * fresh as the account every other surface shows. A number the account doesn't
 * know is left out, never estimated, and after a failed read nothing shows
 * until one works again.
 */
export const LeadCloudUseChip = React.memo(function LeadCloudUseChip({ leadChatId }: { leadChatId: string }) {
  const enabled = useAdeCloudEnabled() && isAdeAvailable(window.ade?.cloud?.listMachines);
  const { result, loadError } = useCloudMachines(enabled, { settle: false });
  // Keeps the account's own refresh going while this shows, whatever else is on screen.
  useCloudAccount(enabled);
  if (!enabled || loadError || result?.state !== "ok" || !result.machines.length) return null;
  return <Chip leadChatId={leadChatId} machines={result.machines as CloudLaneMachine[]} account={hasCloudAccountHours(result.account) ? result.account : null} />;
});

function Chip({ leadChatId, machines, account }: { leadChatId: string; machines: readonly CloudLaneMachine[]; account: CloudAccountState | null }) {
  const lanes = useMemo(() => dashLanes({ machines, account, without: [], now: Date.now() }), [account, machines]);
  const groups = useCloudUseGroups(lanes);
  const mine = groups.find((group) => group.lead?.chatId.toLowerCase() === leadChatId.toLowerCase())?.rows.flatMap((row) => row.lane ?? []) ?? [];
  const running = mine.filter(laneCharged);
  if (!running.length) return null;
  const words = cloudUnitWords(account);
  const sum = (values: ReadonlyArray<number | null | undefined>): number | null =>
    account && values.every((value) => value != null) ? values.reduce<number>((total, value) => total + value!, 0) : null;
  const rate = sum(running.map((lane) => lane.rateMilli));
  const used = sum(mine.map((lane) => lane.machine?.usedMilli));
  return (
    <StatusChip
      tone="neutral"
      icon={<Cloud size={11} weight="fill" />}
      label={`${running.length} cloud ${running.length === 1 ? "computer" : "computers"}${rate != null ? rate > 0 ? `, ${words.hourly(rate / 1000)}` : ", no credits" : ""}`}
      detail={used ? `${words.num(used)} used` : undefined}
      tooltip={`What this Lead uses on ${BRAND.CLOUD_NAME} now${used ? ", and what its computers used this billing period" : ""}`}
      actions={[{ label: "Show", onClick: () => navigateToAppTarget({ kind: "settings", tab: "ade-cloud", anchor: "cloud-lanes" }), testId: "lead-cloud-use-open" }]}
      testId="lead-cloud-use"
    />
  );
}
