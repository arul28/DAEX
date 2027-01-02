import { useEffect, useRef, useState } from "react";
import { BRAND } from "../../../shared/brand";
import type { AdeCloudAccountAnswer } from "../../../shared/adeCloud/accountCalls";
import type { ModelConfig, OpenProjectBinding } from "../../../shared/types";
import type {
  VerifyFeedback, VerifyFinding, VerifyMachineTarget, VerifyRepoConfig, VerifyRepoConfigChange, VerifyRepoSummary, VerifyRun, VerifyTriggerPreset,
} from "../../../shared/verify/verifyTypes";
import { ipcErrorMessage } from "../../lib/format";
import { useLatestCallback } from "../../lib/stableIdentity";
import { accountReadStamp, isAccountReadCurrent } from "../../state/accountScopedStorage";
import { registerAccountOwnedCache } from "../../state/accountOwnedCaches";
import { addVerifyRepo, patchVerifyConfig, patchVerifyRun, readVerifyHome, reportVerifyFailure, verifyConfigNow, whileChangingVerify } from "../../state/verifyHomeStore";
import { showToast } from "../app/toast/toastStore";
import { proofModeConfigChange, proofModeInChange, rememberVerifyProofMode, withProofMode, type VerifyProofMode } from "./verifyProofMode";

/** What the person does on Verify's pages. Each answers what the account said, or null after it told the person why not. */

async function told<T>(title: string, answer: Promise<AdeCloudAccountAnswer<T>>): Promise<T | null> {
  const stamp = accountReadStamp();
  try {
    const given = await whileChangingVerify(answer);
    // Another account signed in meanwhile: this answer is not about it.
    if (!isAccountReadCurrent(stamp)) return null;
    if (given.ok) return given.result;
    showToast({ tone: "error", report: false, title, message: given.message });
  } catch (error) {
    showToast({ tone: "error", title, message: ipcErrorMessage(error) });
  }
  return null;
}

type EnableVerifyOptions = {
  target: VerifyMachineTarget;
  modelConfig: ModelConfig | null;
  trigger: VerifyTriggerPreset;
  proofMode: VerifyProofMode;
};

/** Turn on Verify for a repository with the user's explicit computer, model, visual proof mode, and trigger choices. */
export async function enableVerify(repo: string, options: EnableVerifyOptions, pin: OpenProjectBinding | null): Promise<boolean> {
  const stamp = accountReadStamp();
  const payload: VerifyRepoConfigChange = {
    enabled: true,
    trigger: options.trigger,
    // "Every PR" explicitly includes drafts; clear the default ignoreDrafts filter so it matches the preset.
    ...(options.trigger === "every_pr" ? { filters: { ignoreDrafts: false } } : {}),
    modelConfig: options.modelConfig,
    computeConfig: { target: options.target },
    ...proofModeConfigChange(options.proofMode, null),
  };
  const saved = await told(`Couldn't turn on ${BRAND.VERIFY_TAB_LABEL}`, window.ade.verify.saveRepo({ repo, config: payload }, pin));
  if (!saved || !isAccountReadCurrent(stamp)) return false;
  rememberVerifyProofMode(repo, options.proofMode);
  addVerifyRepo({ repo: saved.repo, config: withProofMode(saved.config, options.proofMode) });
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
  const config = repo ? verifyConfigNow(repo) : null;
  if (repo && config) patchVerifyConfig(repo, { ...config, memoryRules: given.memoryRules });
  if (feedback === "intended_behavior" && !given.memoryRules.some((rule) => rule.sourceFindingId === findingId)) {
    showToast({ tone: "warning", title: "The rule list is full", message: "This bug is marked, but no rule was saved. Delete an old rule to make room." });
  }
  return given.finding;
}

export async function deleteVerifyRule(repo: string, ruleId: string): Promise<boolean> {
  const gone = await told("Couldn't delete the rule", window.ade.verify.deleteMemoryRule({ repo, ruleId }));
  if (!gone) return false;
  const config = verifyConfigNow(repo);
  if (config) patchVerifyConfig(repo, { ...config, memoryRules: config.memoryRules.filter((rule) => rule.id !== ruleId) });
  return true;
}

export function applyVerifyChange(config: VerifyRepoConfig, change: VerifyRepoConfigChange): VerifyRepoConfig {
  const { filters, computeConfig, environmentConfig, ...rest } = change;
  const next: VerifyRepoConfig = {
    ...config,
    ...rest,
    filters: { ...config.filters, ...filters },
    computeConfig: { ...config.computeConfig, ...computeConfig },
    environmentConfig: { ...config.environmentConfig, ...environmentConfig },
  };
  const proofMode = proofModeInChange(change);
  return proofMode ? withProofMode(next, proofMode) : next;
}

export type VerifySaveState = { kind: "idle" | "saving" | "saved" | "error"; message?: string };

/** The saves of one repository. Its card on Home and its settings page share them, so an older save never lands after a newer one. */
type RepoSaves = {
  queue: Promise<unknown>;
  waiting: number;
  /** What the account has, to go back to. */
  kept: VerifyRepoConfig | null;
};
const savesByRepo = new Map<string, RepoSaves>();
registerAccountOwnedCache("verify: saves", () => savesByRepo.clear());
function savesOf(repo: string): RepoSaves {
  const key = repo.toLowerCase();
  const own = savesByRepo.get(key) ?? { queue: Promise.resolve(), waiting: 0, kept: null };
  savesByRepo.set(key, own);
  return own;
}

/** The settings that a change is about, by name. */
const partsOf = (change: VerifyRepoConfigChange): string[] => Object.entries(change).flatMap(([name, value]) => (
  name === "filters" || name === "computeConfig" || name === "environmentConfig" ? Object.keys(value ?? {}).map((part) => `${name}.${part}`) : [name]
));

/**
 * A repository's settings, saved as they are changed, one save at a time and in
 * order. A change shows at once; one the account refuses goes back to what it has.
 */
export function useVerifySettings(summary: VerifyRepoSummary, pin: OpenProjectBinding | null): { config: VerifyRepoConfig; save: (change: VerifyRepoConfigChange) => Promise<boolean>; state: VerifySaveState } {
  const [state, setState] = useState<VerifySaveState>({ kind: "idle" });
  /** Why each setting is not saved. It stays until that setting is, as its text does in its field. */
  const failed = useRef(new Map<string, string>());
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
  // Whose settings these are. Text left in a field is saved as the page closes, which another account's sign-in does too.
  const [stamp] = useState(accountReadStamp);
  const save = useLatestCallback((change: VerifyRepoConfigChange): Promise<boolean> => {
    if (!isAccountReadCurrent(stamp)) return Promise.resolve(false);
    const shown = () => verifyConfigNow(repo) ?? summary.config;
    const saves = savesOf(repo);
    if (!saves.waiting || !saves.kept) saves.kept = shown();
    const requestedProofMode = proofModeInChange(change);
    patchVerifyConfig(repo, applyVerifyChange(shown(), change));
    saves.waiting += 1;
    setState({ kind: "saving" });
    const done = saves.queue.then(async () => {
      if (!isAccountReadCurrent(stamp)) return false;
      const answer = await whileChangingVerify(window.ade.verify.saveRepo({ repo, config: change }, pin)).catch((error: unknown) => {
        reportVerifyFailure(error, "save");
        return { ok: false as const, message: ipcErrorMessage(error) };
      });
      saves.waiting -= 1;
      if (!isAccountReadCurrent(stamp)) return false;
      if (answer.ok) {
        if (requestedProofMode) rememberVerifyProofMode(repo, requestedProofMode);
        saves.kept = requestedProofMode ? withProofMode(answer.result.config, requestedProofMode) : answer.result.config;
      }
      for (const part of partsOf(change)) {
        if (answer.ok) failed.current.delete(part);
        else failed.current.set(part, answer.message);
      }
      // Another change is on its way: the page shows that one already.
      // Rules are learned and deleted by other calls, so a save that is not about them leaves them as they are.
      const kept = saves.kept ?? shown();
      if (!saves.waiting) patchVerifyConfig(repo, change.memoryRules ? kept : { ...kept, memoryRules: shown().memoryRules });
      const problem = [...failed.current.values()].at(-1);
      if (mounted.current) setState(problem !== undefined ? { kind: "error", message: problem } : { kind: saves.waiting ? "saving" : "saved" });
      else if (!answer.ok) showToast({ tone: "error", report: false, title: "Couldn't save your change", message: answer.message });
      return answer.ok;
    });
    saves.queue = done;
    return done;
  });
  return { config: summary.config, save, state };
}
