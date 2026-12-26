import path from "node:path";
import type { AccountProjectView } from "../../../shared/accountProject";
import type { PasswordsProject } from "../../../shared/types/passwords";
import { projectSecretScopes, projectSecretScopesForRoot } from "./projectSecretService";

/**
 * The projects a secret in Passwords & Secrets can be for, each by the key its
 * secrets are saved under (its repository, so every clone on every computer
 * shares them), with the earlier addresses of that repository its secrets are
 * also read from: this computer's folders (`roots`), then the account's other
 * repositories (`accountProjects`, the live ones), which have a copy on another
 * computer or none.
 */
export function listPasswordProjects(roots: readonly string[], accountProjects: readonly AccountProjectView[], accountUserId: string | null): PasswordsProject[] {
  const projects = new Map<string, PasswordsProject>();
  const add = ({ write: scope, read }: ReturnType<typeof projectSecretScopes>, name: string, rootPath: string): void => {
    if (projects.has(scope)) return;
    const aliases = read.filter((key) => key !== scope);
    projects.set(scope, { scope, name, rootPath, ...(aliases.length ? { aliases } : {}) });
  };
  for (const root of roots) add(projectSecretScopesForRoot(root, accountUserId), path.basename(root), root);
  const listed = new Set([...projects.values()].flatMap((project) => [project.scope, ...(project.aliases ?? [])]));
  for (const project of accountProjects) {
    if (!project.repoKey.startsWith("repo:") || [project.repoKey, ...project.aliases].some((key) => listed.has(key))) continue;
    add(projectSecretScopes(project.repoKey, accountUserId), project.displayName ?? project.name, "");
  }
  return [...projects.values()];
}
