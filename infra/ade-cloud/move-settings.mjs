// What `promote-template.mjs --move` and `--move-back` write in `cloud_settings`,
// the server's settings (apps/account-directory/src/cloud/).
//
// The channel's image key, and auto_update_<channel>: the image a passed check
// lets that channel's computers update to on their own. Stable also writes
// template_version, the one setting older Workers read. When the promoted
// release is known, mac_release_version_<channel> says which release the
// channel is on: a DAEX Cloud Mac goes back from Beta to Stable only once
// Stable has caught up with it (src/cloud/updates.ts).
//
// A promotion never raises mac_min_version_<channel>, the floor a DAEX Cloud Mac
// updates to BEFORE its brain starts, while the person waits: a routine release
// reaches a Mac at its first idle moment. Only the owner raises the floor, for a
// breaking change (`cloud-owner.mjs mac-template <channel> --min-version`).
// A move back clears it: a floor above the build it moves back to would still
// force the release that is being taken back.
export const TEMPLATE = "ade";
const VERSION_SHAPE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/;

/** `ade 1.2.130-beta.1` or `v1.2.130-beta.1` → `1.2.130-beta.1`. */
export const bareVersion = (value) => String(value ?? "").trim().replace(/^(?:daex|ade)\s+/, "").replace(/^v/, "");
export const isPrerelease = (value) => bareVersion(value).includes("-");

/** The settings one move writes (`entries`), writes once (`once`), and removes (`cleared`). */
export function settingsOfMove(build, channel, releaseVersion, { back = false, plansReady = false } = {}) {
  const image = `${TEMPLATE}@${build}`;
  const entries = (channel === "stable"
    ? ["template_version_stable", "template_version", "auto_update_stable"]
    : ["template_version_beta", "auto_update_beta"]).map((name) => [name, image]);
  const release = bareVersion(releaseVersion);
  const known = VERSION_SHAPE.test(release);
  if (known) entries.push([`mac_release_version_${channel}`, release]);
  return {
    entries,
    // First promoted template build per channel whose live brain reported `cloudProviderPlans: true`
    // (`ade runtime status --json`, `planSwitch.ts`). Never overwritten on later moves so `--move-back`
    // to a build below the floor turns plans back off, and promoting an older tag without plan support
    // never locks that build as the floor.
    once: !back && plansReady ? [[`provider_plans_ready_${channel}`, image]] : [],
    cleared: back ? [`mac_min_version_${channel}`, ...(known ? [] : [`mac_release_version_${channel}`])] : [],
  };
}
