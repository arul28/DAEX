import { useEffect, useRef, useState } from "react";
import { BRAND } from "../../../shared/brand";
import type { AdeCloudAccountAnswer } from "../../../shared/adeCloud/accountCalls";
import type { OpenProjectBinding } from "../../../shared/types";
import type { VerifyFeedback, VerifyFinding, VerifyRepoConfig, VerifyRepoConfigChange, VerifyRepoSummary, VerifyRun } from "../../../shared/verify/verifyTypes";
import { ipcErrorMessage } from "../../lib/format";
import { useLatestCallback } from "../../lib/stableIdentity";
import { patchVerifyConfig, patchVerifyRun, readVerifyHome, verifyHomeNow } from "../../state/verifyHomeStore";
import { showToast } from "../app/toast/toastStore";

/** What the person does on Verify's pages. Each answers what the account said, or null after it told the person why not. */

async function told<T>(title: string, answer: Promise<AdeCloudAccountAnswer<T>>): Promise<T | null> {
  try {
    const given = await answer;
    if (given.ok) return given.result;
    showToast({ tone: "error", report: false, title, message: given.message });
  } catch (error) {
    showToast({ tone: "error", title, message: ipcErrorMessage(error) });
  }
  return null;
}

/** One click: on, with the defaults, on the computer that has the repository. */
export async function enableVerify(repo: string, machineKey: string, pin: OpenProjectBinding | null): Promise<boolean> {
  const saved = await told(`Couldn't turn on ${BRAND.VERIFY_TAB_LABEL}`, window.ade.verify.saveRepo({ repo, config: { enabled: true, computeConfig: { target: { kind: "own_machine", machineKey } } } }, pin));
  if (!saved) return false;
  await readVerifyHome({ available: true });
  return true;
}

export async function startVerify(repo: string, prNumber: number, pin: OpenProjectBinding | null): Promise<VerifyRun | null> {
  const made = await told(`Couldn't check #${prNumber}`, window.ade.verify.startRun({ repo, prNumber }, pin));
  if (!made) return null;
  patchVerifyRun(made.run);
  return made.run;
}

export async function cancelVerify(runId: string): Promise<VerifyRun | null> {
  const ended = await told("Couldn't stop it", window.ade.verify.cancelRun({ runId }));
  if (ended) patchVerifyRun(ended.run);
  return ended?.run ?? null;
}

export async function answerFinding(runId: string, findingId: string, feedback: VerifyFeedback, repo: string | null): Promise<VerifyFinding | null> {
  const given = await told("Couldn't save your answer", window.ade.verify.sendFeedback({ runId, findingId, feedback }));
  if (!given) return null;
  const config = repo ? verifyHomeNow()?.repos.find((entry) => entry.repo.toLowerCase() === repo.toLowerCase())?.config : null;
  if (repo && config) patchVerifyConfig(repo, { ...config, memoryRules: given.memoryRules });
  return given.finding;
}

export async function deleteVerifyRule(repo: string, ruleId: string): Promise<boolean> {
  const gone = await told("Couldn't delete the rule", window.ade.verify.deleteMemoryRule({ repo, ruleId }));
  if (!gone) return false;
  const config = verifyHomeNow()?.repos.find((entry) => entry.repo.toLowerCase() === repo.toLowerCase())?.config;
  if (config) patchVerifyConfig(repo, { ...config, memoryRules: config.memoryRules.filter((rule) => rule.id !== ruleId) });
  return true;
}

export function applyVerifyChange(config: VerifyRepoConfig, change: VerifyRepoConfigChange): VerifyRepoConfig {
  const { filters, computeConfig, environmentConfig, ...rest } = change;
  return {
    ...config, ...rest,
    filters: { ...config.filters, ...filters }, computeConfig: { ...config.computeConfig, ...computeConfig }, environmentConfig: { ...config.environmentConfig, ...environmentConfig },
  };
}

export type VerifySaveState = { kind: "idle" | "saving" | "saved" | "error"; message?: string };

/**
 * A repository's settings, saved as they are changed, one save at a time and in
 * order. A change shows at once; one the account refuses goes back to what it has.
 */
export function useVerifySettings(summary: VerifyRepoSummary, pin: OpenProjectBinding | null): { config: VerifyRepoConfig; save: (change: VerifyRepoConfigChange) => Promise<boolean>; state: VerifySaveState } {
  const [state, setState] = useState<VerifySaveState>({ kind: "idle" });
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const waiting = useRef(0);
  /** What the account has, to go back to. */
  const kept = useRef(summary.config);
  if (!waiting.current) kept.current = summary.config;
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    if (state.kind !== "saved") return undefined;
    const timer = window.setTimeout(() => setState({ kind: "idle" }), 1_800);
    return () => window.clearTimeout(timer);
  }, [state]);

  const { repo } = summary;
  const save = useLatestCallback((change: VerifyRepoConfigChange): Promise<boolean> => {
    const now = verifyHomeNow()?.repos.find((entry) => entry.repo === repo)?.config ?? summary.config;
    patchVerifyConfig(repo, applyVerifyChange(now, change));
    waiting.current += 1;
    setState({ kind: "saving" });
    const done = queue.current.then(async () => {
      const answer = await window.ade.verify.saveRepo({ repo, config: change }, pin).catch((error: unknown) => ({ ok: false as const, message: ipcErrorMessage(error) }));
      waiting.current -= 1;
      if (answer.ok) kept.current = answer.result.config;
      // Another change is on its way: the page shows that one already.
      if (!waiting.current) patchVerifyConfig(repo, kept.current);
      if (mounted.current) setState(answer.ok ? { kind: waiting.current ? "saving" : "saved" } : { kind: "error", message: answer.message });
      else if (!answer.ok) showToast({ tone: "error", report: false, title: "Couldn't save your change", message: answer.message });
      return answer.ok;
    });
    queue.current = done;
    return done;
  });
  return { config: summary.config, save, state };
}
