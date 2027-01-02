/**
 * `window.ade.verify`, the same in the desktop app and the web client. Settings, reviews and answers
 * are the account's, so they are asked of the account server and need no project open. How a project
 * starts is its computer's: those go to the brain that has the project.
 */
import type { AdeCloudAccountAnswer, AdeCloudAccountCallFn } from "../adeCloud/accountCalls";
import type { OpenProjectBinding } from "../types";
import type {
  VerifyBootTest, VerifyBootTestRequest, VerifyEngineStatus, VerifyEnvironmentProposal, VerifyFeedbackAnswer, VerifyFeedbackRequest, VerifyHome, VerifyRepoConfigChange,
  VerifyRun, VerifyRunDetail, VerifySavedRepo,
} from "./verifyTypes";

type Pin = OpenProjectBinding | null;
type Answer<T> = Promise<AdeCloudAccountAnswer<T>>;

export type VerifyBridge = {
  /** The page. A null result: this server has no Verify yet. `available` false asks GitHub nothing, for a page that reads often. */
  home(args?: { available?: boolean }): Answer<VerifyHome | null>;
  /** Only what `config` names changes. `pin` is the project's computer, which starts looking for work at once. */
  saveRepo(args: { repo: string; config: VerifyRepoConfigChange }, pin?: Pin): Answer<VerifySavedRepo>;
  startRun(args: { repo: string; prNumber: number }, pin?: Pin): Answer<{ run: VerifyRun }>;
  getRun(args: { runId: string }): Answer<VerifyRunDetail>;
  cancelRun(args: { runId: string }): Answer<{ run: VerifyRun }>;
  sendFeedback(args: { runId: string; findingId: string } & VerifyFeedbackRequest): Answer<VerifyFeedbackAnswer>;
  deleteMemoryRule(args: { repo: string; ruleId: string }): Answer<{ ok: true }>;
  getStatus(pin?: Pin): Promise<VerifyEngineStatus>;
  detectEnvironment(pin?: Pin): Promise<VerifyEnvironmentProposal>;
  testBoot(args?: VerifyBootTestRequest, pin?: Pin): Promise<VerifyBootTest>;
};

export type VerifyEngineAction = "getStatus" | "detectEnvironment" | "testBoot" | "wake";

export function createVerifyBridge(accountCall: AdeCloudAccountCallFn, engine: <T>(action: VerifyEngineAction, args: object, pin: Pin) => Promise<T>): VerifyBridge {
  /** The computer asks by itself too, so one that can't be told now is only later. */
  const thenWake = async <T>(answer: Answer<T>, pin: Pin | undefined): Answer<T> => {
    const given = await answer;
    if (given.ok) void Promise.resolve().then(() => engine("wake", {}, pin ?? null)).catch(() => undefined);
    return given;
  };
  return {
    home: (args) => accountCall({ call: "verifyHome", ...(args?.available === false ? { available: false } : {}) }),
    saveRepo: ({ repo, config }, pin) => thenWake(accountCall({ call: "verifySaveRepo", repo, config }), pin),
    startRun: ({ repo, prNumber }, pin) => thenWake(accountCall({ call: "verifyStart", repo, prNumber }), pin),
    getRun: ({ runId }) => accountCall({ call: "verifyRun", runId }),
    cancelRun: ({ runId }) => accountCall({ call: "verifyCancel", runId }),
    sendFeedback: ({ runId, findingId, feedback, note }) => accountCall({ call: "verifyFeedback", runId, findingId, feedback, ...(note ? { note } : {}) }),
    deleteMemoryRule: ({ repo, ruleId }) => accountCall({ call: "verifyDeleteRule", repo, ruleId }),
    getStatus: (pin) => engine("getStatus", {}, pin ?? null),
    detectEnvironment: (pin) => engine("detectEnvironment", {}, pin ?? null),
    testBoot: (args = {}, pin) => engine("testBoot", args, pin ?? null),
  };
}
