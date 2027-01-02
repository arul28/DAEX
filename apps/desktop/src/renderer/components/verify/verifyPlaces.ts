import { useMemo } from "react";
import { accountProjectOrigins } from "../../../shared/accountProject";
import { buildRepositoryCopies, repositoryTabFromAccountProject, type RepositoryCopy } from "../../../shared/repositoryTab";
import type { OpenProjectBinding } from "../../../shared/types";
import { useAccountProjectList, useRepositoryCopySources } from "../../state/useRepositoryCopies";

/** One of the person's computers that has a repository, so it can review its pull requests. */
export type VerifyPlace = { machineKey: string; name: string; isThis: boolean; online: boolean; pin: OpenProjectBinding | null };

export type VerifyPlaces = {
  /** The computers that have this repository (`owner/name`), the best one for a review first. */
  of: (repo: string) => VerifyPlace[];
  nameOf: (machineKey: string | null | undefined) => string;
  /** The account's projects are known, so "no computer has it" can be believed. */
  known: boolean;
};

const NONE: VerifyPlace[] = [];
/** This computer, then one that is on, then the others. */
const rank = (place: VerifyPlace): number => (place.isThis ? 0 : place.online ? 1 : 2);

function placesOf(copies: readonly RepositoryCopy[]): VerifyPlace[] {
  const byKey = new Map<string, VerifyPlace>();
  // A copy whose folder is gone has no address, so another one on the same computer goes first.
  for (const copy of [...copies].sort((a, b) => Number(b.address !== null) - Number(a.address !== null) || Number(b.isMain) - Number(a.isMain))) {
    if (copy.isAdeCloud || !copy.machineKey || byKey.has(copy.machineKey)) continue;
    byKey.set(copy.machineKey, { machineKey: copy.machineKey, name: copy.isThisMachine ? "This computer" : copy.machineName, isThis: copy.isThisMachine, online: copy.online, pin: copy.address });
  }
  return [...byKey.values()].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
}

/** Where each repository of the account is. A review needs a computer that has the project in DAEX. */
export function useVerifyPlaces(): VerifyPlaces {
  const list = useAccountProjectList();
  const sources = useRepositoryCopySources(true);
  return useMemo(() => {
    const byRepo = new Map<string, VerifyPlace[]>();
    const names = new Map<string, string>(Object.entries(list.machineNames ?? {}));
    for (const project of list.projects) {
      const places = placesOf(buildRepositoryCopies(repositoryTabFromAccountProject(project), { ...sources, accountCopies: project.copies }));
      for (const origin of accountProjectOrigins(project)) if (origin.startsWith("github.com/")) byRepo.set(origin.slice("github.com/".length).toLowerCase(), places);
      for (const place of places) names.set(place.machineKey, place.name);
    }
    if (sources.thisMachine?.machineKey) names.set(sources.thisMachine.machineKey, "This computer");
    return {
      of: (repo) => byRepo.get(repo.toLowerCase()) ?? NONE,
      nameOf: (machineKey) => (machineKey ? names.get(machineKey)?.trim() || "a computer" : "a computer"),
      known: list.state === "ready",
    };
  }, [list, sources]);
}
