import { arePathsEqual } from "../../lib/pathUtils";
import type { OpenProjectBinding } from "../../../shared/types/core";
import type { SearchResultItem } from "../../../shared/types/search";

export type UniversalSearchHit = SearchResultItem & { sourcePin?: OpenProjectBinding };

/** Only unquoted tokens change scope. The Work parser still owns its facets. */
export function paletteSearchScope(input: string) {
  const trimmed = input.trim();
  const commandsOnly = trimmed.startsWith(">");
  let projectFilter: string | undefined;
  let tabsOnly = false;
  const words: string[] = [];
  for (const [word] of trimmed.matchAll(/(?:[^\s"]+|"[^"]*"?)+/g)) {
    if (/^project:.+/i.test(word)) projectFilter = word.slice(8).replace(/^"|"$/g, "").trim() || undefined;
    else if (/^kind:tabs?$/i.test(word)) tabsOnly = true;
    else words.push(word);
  }
  return { query: commandsOnly ? trimmed.slice(1).trim() : words.join(" "), commandsOnly, tabsOnly, projectFilter };
}

export function searchMachine(pin?: OpenProjectBinding | null) {
  return pin?.kind === "remote" ? pin.targetId : "local";
}

/** Equal file paths, branch names and ids on different copies are different destinations. */
export function searchHitKey(hit: UniversalSearchHit) {
  return JSON.stringify([searchMachine(hit.sourcePin), hit.projectId ?? hit.projectRoot ?? hit.sourcePin?.rootPath, hit.kind, hit.id]);
}

export function belongsToCopy(hit: UniversalSearchHit, copy: OpenProjectBinding | null) {
  const root = hit.projectRoot ?? hit.sourcePin?.rootPath;
  if (searchMachine(hit.sourcePin) !== searchMachine(copy)) return false;
  if (copy?.kind === "remote" && hit.projectId) return copy.projectId === hit.projectId;
  return !root || (copy?.kind === "local" ? arePathsEqual(copy.rootPath, root) : copy?.rootPath === root);
}
