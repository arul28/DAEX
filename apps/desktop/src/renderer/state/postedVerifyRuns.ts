import { useEffect, useSyncExternalStore } from "react";
import { isVerifyRunLive, type VerifyFinding, type VerifyRunDetail } from "../../shared/verify/verifyTypes";
import { useDocumentVisible } from "../lib/useDocumentVisible";
import { registerAccountOwnedCache, useAccountOwnedDropEpoch } from "./accountOwnedCaches";
import { accountReadStamp, isAccountReadCurrent } from "./accountScopedStorage";
import { reportVerifyFailure } from "./verifyHomeStore";

/**
 * Reviews that a pull request's comments name. A review posts when it is over,
 * so each is read once, from the account and never from GitHub, when its
 * comment is first drawn. Null: this account cannot read it, so the comment's
 * own text is shown.
 */
const reads = new Map<string, VerifyRunDetail | null>();
const KEPT = 40;
/** When a read that failed on its way may be tried again, the next time its comment is drawn. */
const retryAt = new Map<string, number>();
const RETRY_MS = 30_000;
const ENDING_MS = 10_000;
/** Counts the answers given to bugs. A read that one of them overtook says what was true before it. */
let answers = 0;
/** Reads on their way. */
const busy = new Set<string>();
const listeners = new Set<() => void>();
const changed = () => { for (const listener of listeners) listener(); };
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

registerAccountOwnedCache("verify: reviews in pull requests", () => {
  reads.clear();
  retryAt.clear();
  busy.clear();
  changed();
});

function put(runId: string, detail: VerifyRunDetail | null): void {
  reads.set(runId, detail);
  for (const key of reads.keys()) {
    if (reads.size <= KEPT) break;
    if (key !== runId) reads.delete(key);
  }
  changed();
}

function read(runId: string): void {
  const bridge = window.ade?.verify;
  if (!bridge) { put(runId, null); return; }
  if (busy.has(runId)) return;
  busy.add(runId);
  const stamp = accountReadStamp();
  const from = answers;
  void bridge.getRun({ runId }).catch((error: unknown) => {
    reportVerifyFailure(error, "posted-run");
    return { ok: false as const, code: "network" };
  }).then((answer) => {
    // Another account's turn: `busy` was emptied for it.
    if (!isAccountReadCurrent(stamp)) return;
    busy.delete(runId);
    if (answer.ok && answers !== from) { read(runId); return; }
    if (answer.ok) { put(runId, answer.result); return; }
    if (answer.code !== "not_found") retryAt.set(runId, Date.now() + RETRY_MS);
    // A review that could be read before keeps what it said.
    if (!reads.get(runId)) put(runId, null);
  });
}

/** Undefined while it is being read. */
export function usePostedVerifyRun(runId: string): VerifyRunDetail | null | undefined {
  const detail = useSyncExternalStore(subscribe, () => reads.get(runId));
  const epoch = useAccountOwnedDropEpoch();
  const visible = useDocumentVisible();
  const wanted = detail === undefined;
  useEffect(() => {
    const again = retryAt.get(runId);
    if (reads.has(runId) && (again === undefined || Date.now() < again)) return;
    retryAt.delete(runId);
    read(runId);
  }, [epoch, runId, wanted]);
  // It posts a moment before it says that it is over.
  const ending = detail ? isVerifyRunLive(detail.run.status) : false;
  useEffect(() => {
    if (!ending || !visible) return undefined;
    const timer = window.setInterval(() => read(runId), ENDING_MS);
    return () => window.clearInterval(timer);
  }, [ending, epoch, runId, visible]);
  return detail;
}

/** An answer given to one bug shows in every card of its review. */
export function patchPostedFinding(runId: string, next: VerifyFinding): void {
  answers += 1;
  const detail = reads.get(runId);
  if (detail) put(runId, { ...detail, findings: detail.findings.map((finding) => (finding.id === next.id ? next : finding)) });
}
