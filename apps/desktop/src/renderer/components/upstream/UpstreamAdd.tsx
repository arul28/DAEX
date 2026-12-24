import { BRAND } from "../../../shared/brand";
import { UpstreamJoin } from "../../../shared/upstreamJoin/UpstreamJoin";
import type { JoinResult } from "../../../shared/upstreamJoin/upstreamJoinModel";
import { UPSTREAM_ROUTE } from "../../../shared/upstreamRoutes";
import { runAccountCall } from "../../lib/adeCloudAccountRead";
import { extractError } from "../../lib/format";
import { openExternalUrl } from "../../lib/openExternal";
import { BotAvatar } from "../bots/avatar/BotAvatar";
import { UPSTREAM_OTTER, UpstreamBack, UpstreamCard } from "./upstreamParts";

async function send(repo: string): Promise<JoinResult> {
  try {
    const answer = await runAccountCall({ call: "upstreamJoin", repo });
    if (answer?.ok) return answer.result;
    return { state: "refused", message: answer?.message ?? `This version of ${BRAND.NAME} can't send a project. Update it, then submit again.` };
  } catch (error) {
    return { state: "refused", message: extractError(error) };
  }
}

/** A person adds an open source project of theirs. The form is the website's. */
export function UpstreamAdd() {
  return (
    <div className="up-page">
      <UpstreamBack to={UPSTREAM_ROUTE} />
      <UpstreamCard className="up-add" label="Add your project">
        <div className="up-add-scroll">
          <header>
            <h1>Add your project</h1>
            <p>People fix your issues with their own AI plan. You review each pull request.</p>
          </header>
          <UpstreamJoin send={send} openUrl={openExternalUrl} otter={<BotAvatar look={UPSTREAM_OTTER} size={104} playbackGroup="upstream-otter" />} />
        </div>
      </UpstreamCard>
    </div>
  );
}
