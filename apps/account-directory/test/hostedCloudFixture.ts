import { createHostedProject, reserveHostedProject } from "../src/accountProjects/store";
import { artifactsGitHost } from "../src/artifacts/binding";
import { publishMove } from "../src/artifacts/publishMove";
import { utcDay } from "../src/cloud/plans";
import type { CloudEnv } from "../src/cloud/store";

/** Exercise the real account aliases and publish transaction without a network upload. */
export async function hostedCloudProject(env: CloudEnv, userId: string, now: number) {
  const slug = "abc123".repeat(4);
  const origin = `${artifactsGitHost(env)}/p/${slug}`;
  const intent = await reserveHostedProject(env.DB, userId, slug, env.ARTIFACTS_NAMESPACE ?? "test", now, utcDay(now), null);
  if (!intent) throw new Error("Hosted project reservation failed");
  const id = await createHostedProject(env.DB, userId, {
    host: "daex", stableId: slug, repoKey: `repo:${origin}`, name: "My Project", owner: "p",
    defaultBranch: "main", canonicalRepoKey: null, repoId: null,
  }, intent, now);
  const publish = async () => {
    const fixture = { ...env, ARTIFACTS_NAMESPACE: env.ARTIFACTS_NAMESPACE ?? "test", ARTIFACTS: {
      get: async () => ({ listRefs: async () => ({ head: null, refs: [] }) }),
    } } as unknown as CloudEnv;
    let moveId: string | undefined;
    for (const action of ["publish/start", "publish/freeze", "publish/switch"] as const) {
      const response = await publishMove(fixture, new Request("https://directory.test"), userId, id, action,
        { moveId, targetOwner: "Acme", targetName: "Published", targetRepoId: 123 }, now, false);
      if (action === "publish/start") moveId = (await response.json() as { moveId: string }).moveId;
      if (!response.ok) throw new Error(`${action} failed with ${response.status}`);
    }
  };
  return { id, origin, remote: `https://${origin}.git`, published: "github.com/acme/published", publish };
}
