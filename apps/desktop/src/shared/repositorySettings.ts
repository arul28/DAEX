import { BRAND } from "./brand";
import type { RepositorySettingsIgnored } from "./types/config";

/**
 * What to tell the person about settings that came with their repository in its
 * `local.yaml`: DAEX does not use these. One wording for the Settings banner
 * and `daex lanes create`.
 */

const LABELS: Readonly<Record<string, string>> = {
  laneEnvInit: "lane setup",
  laneTemplates: "lane templates",
  defaultLaneTemplate: "lane templates",
  laneOverlayPolicies: "lane rules",
  laneCleanup: "lane cleanup",
  laneHotSpares: "spare lanes",
  git: "where new lanes start",
  automations: "automations",
  testSuites: "test suites",
  issueTrackers: "Jira projects",
  ui: "app settings",
  usage: "spend cap",
  "ai.permissions": "agent permissions",
  "ai.apiKeys": "API keys",
  "ai.customModelSlugs": "extra models",
  github: "pull request settings",
  "github.prTranscriptGists": "chat transcripts on pull requests",
  project: "project icon",
  environments: "environments",
};

/** Only the settings file has these. */
const NO_SCREEN = new Set(["laneOverlayPolicies", "laneHotSpares", "testSuites"]);

function labelOf(key: string): string {
  if (LABELS[key]) return LABELS[key];
  if (key === "ai" || key.startsWith("ai.") || key === "providers") return "AI settings";
  return key;
}

function inWords(names: readonly string[]): string {
  return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

export function repositorySettingsNotice(notice: RepositorySettingsIgnored): { title: string; detail: string } {
  const named = (keys: readonly string[]) => inWords([...new Set(keys.map(labelOf))]);
  const byHand = notice.ignored.filter((key) => NO_SCREEN.has(key));
  return {
    title: `${BRAND.NAME} doesn't use some settings from this repository.`,
    detail: [
      `These settings in ${notice.file} came with the repository, so ${BRAND.NAME} doesn't use them: ${named(notice.ignored)}.`,
      ...(byHand.length < notice.ignored.length ? [`Set up the ones you want in ${BRAND.NAME}.`] : []),
      ...(byHand.length > 0 ? [`Your own ${named(byHand)} go in ${notice.savedAt}.`] : []),
    ].join(" "),
  };
}
