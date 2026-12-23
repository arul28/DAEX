/**
 * What a new computer must be able to do for the work it is made for.
 *
 * The web app and this server go live at a merge, but a new computer runs the
 * DAEX of its channel's image, which comes with a release. Until then a new
 * kind of work would make a computer that can't do it: the person waits, sees
 * an error, and has a computer nobody needs. So the server refuses first, and
 * says why.
 *
 * To add one: name it in `CLOUD_COMPUTER_FEATURES` (each computer reports that
 * list at every start) and add its line to `NEEDS`.
 */
import { GIT_ORIGIN } from "../artifacts/contract";
import type { CloudComputerFeature, CloudUpdateChannel } from "./contract";
import { adeVersionAtLeast } from "./copies";
import { fail } from "./http";
import { logCloud, namesFeature, readSetting, reportCloudFailure, type CloudEnv } from "./store";
import { MAC_TEMPLATE_VERSION, parseAdeTemplateBuild } from "./updates";

type NewComputer = {
  /** The image it starts from; `MAC_TEMPLATE_VERSION` for a Mac, which has none and updates itself at each start. */
  templateVersion: string;
  channel: CloudUpdateChannel;
  /** The repository of the lane it is made for. */
  projectOrigin: string | null;
};

type Need = {
  feature: CloudComputerFeature;
  neededFor: (computer: NewComputer) => boolean;
  /** For one that images had before computers reported it: the first Linux image, and the first DAEX version on a Mac. */
  since?: { build: number; version: string };
  refusal: string;
};

const NEEDS: readonly Need[] = [
  {
    feature: "hosted_projects",
    neededFor: ({ projectOrigin }) => projectOrigin != null && GIT_ORIGIN.test(projectOrigin),
    since: { build: 274, version: "1.2.152" },
    refusal: "New DAEX Cloud computers can't open a project that DAEX keeps for you yet. Try again after the next DAEX update, or publish the project to GitHub.",
  },
];

/**
 * Whether a new computer can do it. Null when nobody can tell yet: no computer
 * made from this image has reported in. Then the work starts, and the first
 * one to start answers for the rest, so a new release never holds anybody up.
 */
async function newComputerCan(env: CloudEnv, { templateVersion, channel }: NewComputer, need: Need): Promise<boolean | null> {
  if (templateVersion === MAC_TEMPLATE_VERSION) {
    const [newest, minVersion] = await Promise.all([
      env.DB.prepare(`
        select ade_version, ade_features from cloud_computers
        where template_version = ? and channel = ? and ade_version_at is not null
        order by ade_version_at desc limit 1
      `).bind(templateVersion, channel).first<{ ade_version: string | null; ade_features: string | null }>(),
      readSetting(env, `mac_min_version_${channel}`),
    ]);
    if (!newest?.ade_version) return null;
    if (namesFeature(newest.ade_features, need.feature)) return true;
    if (need.since && adeVersionAtLeast(newest.ade_version, need.since.version)) return true;
    // A new Mac updates to at least this version first, so an older one's report says nothing about it.
    return minVersion?.trim() && !adeVersionAtLeast(newest.ade_version, minVersion.trim()) ? null : false;
  }
  const build = parseAdeTemplateBuild(templateVersion);
  if (build == null) return null;
  if (need.since && build >= need.since.build) return true;
  // "No" only from a computer that was made from this image: an update names the new image before that one started.
  const reports = await env.DB.prepare(`
    select max(names) as has, max(1 - names) filter (where update_started_at is null) as lacks from (
      select update_started_at, instr(',' || coalesce(ade_features, '') || ',', ',' || ? || ',') > 0 as names
      from cloud_computers where template_version = ? and ade_version_at is not null
    )
  `).bind(need.feature, templateVersion).first<{ has: number | null; lacks: number | null }>();
  return reports?.has ? true : reports?.lacks ? false : null;
}

/** The refusal of a computer that could not do the work it is made for, before anything is made; else null. */
export async function newComputerRefusal(env: CloudEnv, userId: string, computer: NewComputer): Promise<Response | null> {
  for (const need of NEEDS) {
    if (!need.neededFor(computer)) continue;
    const can = await newComputerCan(env, computer, need).catch((error: unknown) => {
      // Not knowing never stops a start.
      reportCloudFailure("cloud.new_computer_needs_unreadable", { feature: need.feature, message: error instanceof Error ? error.message : "unknown" });
      return null;
    });
    if (can !== false) continue;
    logCloud("cloud.create_refused_image_too_old", { userId, feature: need.feature, templateVersion: computer.templateVersion, channel: computer.channel });
    return fail("computer_image_too_old", need.refusal, 409, { feature: need.feature });
  }
  return null;
}
