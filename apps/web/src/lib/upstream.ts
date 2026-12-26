/**
 * Upstream's public data (`apps/account-directory/src/cloud/upstreamPublic.ts`):
 * the open issues of the projects that joined, and a project that asks to
 * join. No sign-in, and no word about who works on an issue.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { accountDirectoryBase } from "./accountDirectory";
import { LINKS } from "./links";
import { BRAND } from "../../../desktop/src/shared/brand";
import { CLOUD_PUBLIC_UPSTREAM_PATH, CLOUD_PUBLIC_UPSTREAM_PROJECTS_PATH, type CloudUpstreamJoin, type CloudUpstreamJoinAnswer, type CloudUpstreamPublic } from "../../../account-directory/src/cloud/contract";
import type { JoinResult } from "../../../desktop/src/shared/upstreamJoin/upstreamJoinModel";

const ACCOUNT_DIRECTORY = accountDirectoryBase(import.meta.env.VITE_ADE_ACCOUNT_DIRECTORY_URL as string | undefined);
/** The waits before each new try. The server can take 30 seconds to ask GitHub again, so together they are longer. */
const ASK_AGAIN_MS = [4_000, 4_000, 6_000, 8_000, 12_000, 20_000];

export type UpstreamTask = CloudUpstreamPublic["tasks"][number];

/** The issue in the web app, where a person picks a model and starts. */
export const upstreamTaskHref = (task: Pick<UpstreamTask, "repo" | "number">): string => `${LINKS.webClient}/upstream/${task.repo}/${task.number}`;

export type UpstreamList = {
  /** Null until the first answer. */
  data: CloudUpstreamPublic | null;
  /** Issues are missing, and no further try comes by itself. */
  failed: boolean;
  retry: () => void;
};

/** The public list. While GitHub has not answered for every project, it asks again a few times. */
export function useUpstreamList(): UpstreamList {
  const [data, setData] = useState<CloudUpstreamPublic | null>(null);
  const [failed, setFailed] = useState(false);
  const [round, setRound] = useState(0);
  const asked = useRef(0);

  useEffect(() => {
    const stop = new AbortController();
    let timer = 0;
    const read = async () => {
      try {
        const response = await fetch(`${ACCOUNT_DIRECTORY}${CLOUD_PUBLIC_UPSTREAM_PATH}`, { credentials: "omit", signal: stop.signal });
        if (!response.ok) throw new Error(String(response.status));
        const next = (await response.json()) as CloudUpstreamPublic;
        const wait = next.waiting ? ASK_AGAIN_MS[asked.current] : undefined;
        asked.current += 1;
        setData(next);
        setFailed(next.waiting && wait === undefined);
        if (wait !== undefined) timer = window.setTimeout(() => void read(), wait);
      } catch {
        // Offline, blocked or a server error: the page says so and offers another try.
        if (!stop.signal.aborted) setFailed(true);
      }
    };
    void read();
    return () => {
      stop.abort();
      window.clearTimeout(timer);
    };
  }, [round]);

  const retry = useCallback(() => {
    asked.current = 0;
    setFailed(false);
    setRound((n) => n + 1);
  }, []);
  return { data, failed, retry };
}

/** Sends a project to DAEX. The server looks for the rules file first. */
export async function joinUpstream(repo: string): Promise<JoinResult> {
  try {
    const response = await fetch(`${ACCOUNT_DIRECTORY}${CLOUD_PUBLIC_UPSTREAM_PROJECTS_PATH}`, {
      method: "POST",
      credentials: "omit",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ repo } satisfies CloudUpstreamJoin),
    });
    const body = (await response.json()) as CloudUpstreamJoinAnswer | { error?: { message?: string } };
    if (response.ok && "state" in body) return body;
    return { state: "refused", message: ("error" in body && body.error?.message) || "That did not work. Try again in a minute." };
  } catch {
    return { state: "refused", message: `${BRAND.NAME} did not answer. Check your connection and try again.` };
  }
}
