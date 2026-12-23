/**
 * The temp folders DAEX uses as the working directory of its own one-shot
 * provider runs: chat titles, status lines, next-prompt guesses, model probes.
 * Some provider CLIs save those runs in the person's own session history, so
 * session discovery drops every run whose folder is one of these. Create such
 * a folder with a name from this list; a name that ends in "-" takes a random
 * suffix.
 */
export const HELPER_RUN_FOLDERS = {
  providerTask: "ade-provider-task",
  acpModelProbe: "ade-acp-model-probe",
  codexHelper: "ade-codex-helper-",
  codexModelProbe: "ade-codex-probe-",
  nextPrompt: "ade-next-prompt-",
  turnEndAsk: "ade-turn-end-ask-",
} as const;

const HELPER_RUN_FOLDER_PATTERN = new RegExp(
  `(?:^|[\\\\/])(?:${Object.values(HELPER_RUN_FOLDERS)
    .map((name) => (name.endsWith("-") ? `${name}[^\\\\/]+` : name))
    .join("|")})(?:[\\\\/]|$)`,
  "u",
);

/** True for a path in a folder DAEX made for one of its own helper runs. */
export function isHelperRunFolder(folder: string): boolean {
  return HELPER_RUN_FOLDER_PATTERN.test(folder);
}
