import type { CloudRunnerFacts } from "./runnerComputers";
import type { FirstMessageProof } from "./adProof";
import type { CloudInstance } from "./contract";
import { fail, json } from "./http";

/**
 * How a computer create ended, shared by the create route (`routes.ts`) and
 * the server launcher (`launches.ts`), so neither imports the other.
 */

/** A repeated request id: the computer that request made, or a create still in flight. */
export type ReplayOutcome = { kind: "replayed"; instance: CloudInstance } | { kind: "in_progress" };

/**
 * How a create ended, for a caller inside the server (the launcher) that acts
 * on it without decoding HTTP: `made` by this call (`answer` is the route's
 * 201 body), `replayed` (an earlier request with the same id made it), a
 * create still `in_progress`, or `refused` with the route's own answer.
 */
export type CreateComputerOutcome =
  | { kind: "made"; instance: CloudInstance; answer: unknown }
  | ReplayOutcome
  | { kind: "refused"; response: Response };

/**
 * What the server itself adds to a create made for one of its own flows (the
 * server launcher): env the client could not set, and statements that land in
 * the adoption's batch, so they hold exactly when the computer was made.
 */
export type CreateComputerExtras = {
  clientRequest?: Request;
  body: Record<string, unknown>;
  serverEnv?: Record<string, string>;
  onMade?: (instance: CloudInstance) => D1PreparedStatement[];
  /** The disk this launch's repository's setup grew to before: a plain create starts there, inside its size's disk (`setupStartDiskGb`). */
  setupDiskGb?: number | null;
  /**
   * A server move onto a smaller disk than its source has: the new disk. Set
   * only by the move job (`moves.ts`), which checked that the files fit and
   * checks again before it copies. A move an app runs itself has no such
   * check, so its body can't ask for one and its disk is the source's.
   */
  moveDiskGb?: number;
  /** Pricing v3: a person's first message for the new computer, its proof (`adProof.ts` `firstMessageRate`). */
  adProof?: FirstMessageProof;
  /**
   * An app's own create: no new computer at a legacy size. Checked after the
   * replay, so a create that worked while the size was offered still answers its
   * computer. The launcher checks its own (a lane may come back at the legacy size it ran at).
   */
  refuseLegacySize?: boolean;
  /** The server launcher's Mac lane (`os: "mac"`): the only create that may make a Mac. */
  mac?: boolean;
  /**
   * The bot the new computer is home to: set only by the `bot` launch
   * (`handleBotStart`). A client's metadata never names one
   * (`CLOUD_BOT_METADATA` is dropped from it).
   */
  bot?: { botId: string; projectOrigin: string | null };
  /**
   * The local chat this borrowed runner computer belongs to: set only by the
   * `runner` launch (`handleRunnerStart`). Client metadata never names one
   * (`CLOUD_RUNNER_METADATA` is stripped from client metadata).
   */
  runner?: CloudRunnerFacts;
  /**
   * Server-resolved per-repo snapshot for this launch (`repoSnapshots.ts`).
   * Strictly resolved server-side by authenticated `userId` — NEVER supplied by a client.
   * `snapshotName` is passed to the provider, while `baseTemplateVersion` (`ade@N`) is
   * stored on `cloud_computers.template_version` so update/rollback logic stays intact.
   */
  repoSnapshot?: {
    id: string;
    snapshotName: string;
    baseTemplateVersion: string;
    diskGb: number;
    sizeBytes?: number | null;
    region: string | null;
  };
  /** Whether this launch is eligible to build/use a per-repo warm snapshot (for `cloud_snapshot` analytics). */
  snapshotEligible?: boolean;
};

export const createInProgress = () => fail("create_in_progress", "DAEX Cloud is still making this computer. Try again in a moment.", 409);

/** The route's answer for a create's outcome: 201, 200 for a replay, 409 while one is in flight, or the refusal. */
export function createAnswerOf(outcome: CreateComputerOutcome): Response {
  if (outcome.kind === "made") return json(outcome.answer, 201);
  if (outcome.kind === "replayed") return json(outcome.instance, 200);
  if (outcome.kind === "in_progress") return createInProgress();
  return outcome.response;
}
