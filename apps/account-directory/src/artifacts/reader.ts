import { advertisedRefs } from "./gitProxy";
import { fail, json } from "../cloud/http";
import type { CloudEnv } from "../cloud/store";
import { artifacts, missing } from "./binding";
import type { HostedAction } from "./contract";
import type { HostedRow } from "./tokens";

export async function readHosted(env: CloudEnv, row: HostedRow, action: HostedAction, params: URLSearchParams) {
  const notFound = () => fail("not_found", "That file or revision wasn't found.", 404);
  const ref = params.get("ref") || row.default_branch;
  const path = params.get("path") ?? "";
  const parts = path ? path.split("/") : [];
  if (parts.length > 32 || parts.some((s) => !s || s === "." || s === "..") || path.length > 2048 || ref.length > 255
    || /[\0\r\n]/.test(ref + path)) return fail("bad_request", "Check the path or revision.", 400);
  const repo = await artifacts(env)!.get(row.slug);
  try {
    if (action === "refs") {
      const cursor = params.get("cursor");
      return json(repo.listRefs ? await repo.listRefs(cursor ? { cursor } : {}) : await advertisedRefs(env, row, repo));
    }
    if (action === "file") {
      if (!path) return notFound();
      const file = await repo.readFile({ ref, path });
      if (!file) return notFound();
      return new Response(file.stream(), { headers: { "cache-control": "private, no-store", "content-type": "application/octet-stream",
        "content-disposition": "attachment", "x-content-type-options": "nosniff" } });
    }
    if (action === "commits") {
      const limit = Number(params.get("limit") ?? 50), offset = Number(params.get("offset") ?? 0);
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0) return fail("bad_request", "Invalid history page.", 400);
      return json({ commits: await repo.log({ ref, limit, offset }) });
    }
    const [commit] = await repo.log({ ref, limit: 1 });
    if (!commit) return notFound();
    let entries = await repo.readTree(commit.treeHash);
    for (const part of parts) {
      const dir = entries?.find((entry) => entry.name === part && entry.type === "tree");
      if (!dir) return notFound();
      entries = await repo.readTree(dir.hash);
    }
    return entries ? json({ entries, ref: commit.hash, path }) : notFound();
  } catch (error) {
    if (missing(error)) return notFound();
    throw error;
  } finally { repo[Symbol.dispose]?.(); }
}
