import { useEffect, useSyncExternalStore } from "react";
import type { VerifyFinding, VerifyRunDetail } from "../../shared/verify/verifyTypes";
import { registerAccountOwnedCache } from "./accountOwnedCaches";
import { accountReadStamp, isAccountReadCurrent } from "./accountScopedStorage";

/**
 * Reviews that a pull request's comments name. A review posts when it is over,
 * so each is read once, from the account and never from GitHub, when its
 * comment is first drawn. Null: this account cannot read it, so the comment's
 * own text is shown.
 */
const reads = new Map<string, VerifyRunDetail | null | undefined>();
const KEPT = 40;
/** When a read that failed on its way may be tried again, the next time its comment is drawn. */
const retryAt = new Map<string, number>();
const RETRY_MS = 30_000;
const listeners = new Set<() => void>();
const changed = () => { for (const listener of listeners) listener(); };
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

registerAccountOwnedCache("verify: reviews in pull requests", () => {
  reads.clear();
  retryAt.clear();
  changed();
});

function put(runId: string, detail: VerifyRunDetail | null): void {
  reads.set(runId, detail);
  for (const key of reads.keys()) {
    if (reads.size <= KEPT) break;
    if (key !== runId && reads.get(key) !== undefined) reads.delete(key);
  }
  changed();
}

/** Undefined while it is being read. */
export function usePostedVerifyRun(runId: string): VerifyRunDetail | null | undefined {
  const detail = useSyncExternalStore(subscribe, () => reads.get(runId));
  const wanted = detail === undefined;
  useEffect(() => {
    const again = retryAt.get(runId);
    if (reads.has(runId) && (again === undefined || Date.now() < again)) return;
    retryAt.delete(runId);
    const bridge = window.ade?.verify;
    if (!bridge) { put(runId, null); return; }
    reads.set(runId, undefined);
    const stamp = accountReadStamp();
    void bridge.getRun({ runId }).catch(() => ({ ok: false as const, code: "network" })).then((answer) => {
      if (!isAccountReadCurrent(stamp)) return;
      if (!answer.ok && answer.code !== "not_found") retryAt.set(runId, Date.now() + RETRY_MS);
      put(runId, answer.ok ? answer.result : null);
    });
  }, [runId, wanted]);
  return detail;
}

/** An answer given to one bug shows in every card of its review. */
export function patchPostedFinding(runId: string, next: VerifyFinding): void {
  const detail = reads.get(runId);
  if (detail) put(runId, { ...detail, findings: detail.findings.map((finding) => (finding.id === next.id ? next : finding)) });
}
