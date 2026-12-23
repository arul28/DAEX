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
  /** The repositories it is made to work on: its lane's, its bot's, its runner's. */
  projectOrigins: readonly (string | null | undefined)[];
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
    neededFor: ({ projectOrigins }) => projectOrigins.some((origin) => origin != null && GIT_ORIGIN.test(origin)),
    since: { build: 274, version: "1.2.152" },
    refusal: "New DAEX Cloud computers can't open a project that DAEX keeps for you yet. Try again after the next DAEX update, or publish the project to GitHub.",
  },
];

/**
 * Whether a new computer can do it. Null when nobody can tell yet: no computer
 * that runs what a new one gets has reported in. Then the work starts, and the
 * first one to start answers for the rest, so a new release never holds anybody up.
 */
async function newComputerCan(env: CloudEnv, { templateVersion, channel }: NewComputer, need: Need): Promise<boolean | null> {
  if (templateVersion === MAC_TEMPLATE_VERSION) {
    // Every start brings a Mac to at least this version, which moves with each release. A Mac below it says nothing.
    const minVersion = (await readSetting(env, `mac_min_version_${channel}`))?.trim();
    if (!minVersion) return null;
    const knownFrom = (version: string) => need.since != null && adeVersionAtLeast(version, need.since.version);
    if (knownFrom(minVersion)) return true;
    const { results } = await env.DB.prepare(`
      select distinct ade_version, ade_features from cloud_computers
      where template_version = ? and channel = ? and ade_version is not null and ade_features is not null
    `).bind(templateVersion, channel).all<{ ade_version: string; ade_features: string }>();
    const current = results.filter((mac) => adeVersionAtLeast(mac.ade_version, minVersion));
    return current.length ? current.some((mac) => knownFrom(mac.ade_version) || namesFeature(mac.ade_features, need.feature)) : null;
  }
  const build = parseAdeTemplateBuild(templateVersion);
  if (build == null) return null;
  if (need.since && build >= need.since.build) return true;
  // Only a computer made from this image and never updated speaks for it: an update writes the new image's name
  // before that image starts, and one that was put off or failed keeps the report of the image it left.
  const reports = await env.DB.prepare(`
    select max(instr(',' || ade_features || ',', ',' || ? || ',') > 0) as can
    from cloud_computers where template_version = ? and previous_template is null and ade_version_at is not null and ade_features is not null
  `).bind(need.feature, templateVersion).first<{ can: number | null }>();
  return reports?.can == null ? null : reports.can === 1;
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
