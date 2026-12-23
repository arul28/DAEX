/**
 * Silent desktop auto-approval for DAEX Cloud server launches that fall back
 * to `needs_approval` (for example, an older template or a datacenter-IP
 * challenge). Uses the same `/device/approve` ticket + hidden window path as
 * `cloudMachineCreator.ts`, binds approval to the launch's owning account so
 * an account switch can never approve another account's computer, probes
 * `GET /device/approve` before retrying ambiguous transport errors, and
 * remembers outcomes per `userCode` so claimed codes never show dead links.
 */

import type { CloudLaunchRecord } from "../../../../../account-directory/src/cloud/contract";
import { getErrorMessage } from "../shared/utils";
import {
  CloudApprovalTicketError,
  requestCloudApprovalTicket,
  type CloudApprovalMode,
  type CloudMachineCreatorDeps,
} from "./cloudMachineCreator";
import type { Logger } from "./cloudLaneLaunchSteps";

export type DesktopApprovalPhase = "running" | "needs_person" | "closed" | "timed_out" | "browser_fallback";

type TicketRequestOutcome =
  | { ok: true; url: string; mode: CloudApprovalMode }
  | { ok: false; error: unknown };

type ApprovalCodeLookup = "pending" | "started" | "approved" | "gone" | "unknown";

const TRANSIENT_TICKET_RETRY_DELAY_MS = 1_500;
const APPROVE_PROBE_TIMEOUT_MS = 10_000;

/** Extracts the `sub` claim from a JWT bearer token without verifying signature (account-match guard only). */
export function jwtSubject(token: string | null | undefined): string | null {
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const parsed = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as { sub?: unknown };
    return typeof parsed?.sub === "string" && parsed.sub.trim() ? parsed.sub.trim() : null;
  } catch {
    return null;
  }
}

/** HTTP refusals that happen strictly before `claimForClerkSignIn` runs on `/device/approve`. */
function isPreClaimRetryableError(error: unknown): boolean {
  if (!(error instanceof CloudApprovalTicketError)) return false;
  return error.status === 408
    || error.status === 429
    || error.status === 502
    || error.status === 503
    || error.status === 522;
}

/** Transport drops or gateway timeouts where the Worker may have claimed the code before the response dropped. */
function isAmbiguousTransportError(error: unknown): boolean {
  if (!(error instanceof CloudApprovalTicketError)) return false;
  return error.status === null || error.status === 504 || error.status === 524;
}

function isSpentApprovalCodeError(error: unknown): boolean {
  if (!(error instanceof CloudApprovalTicketError)) return false;
  return error.status === 409
    || error.status === 410
    || error.status === 404
    || error.code === "already_used"
    || error.code === "expired"
    || error.code === "not_found";
}

async function tryRequestTicket(
  args: Parameters<typeof requestCloudApprovalTicket>[0],
): Promise<TicketRequestOutcome> {
  try {
    const ticket = await requestCloudApprovalTicket(args);
    return { ok: true, ...ticket };
  } catch (error) {
    return { ok: false, error };
  }
}

/**
 * Read-only, unthrottled probe (`GET /device/approve?user_code=`) used only
 * after an ambiguous transport drop so we never blind-retry a POST that already
 * claimed the code and discarded its one-time ticket.
 */
async function probeApprovalCodeState(args: {
  directory: string;
  token: string;
  userCode: string;
  fetch?: CloudMachineCreatorDeps["fetch"];
  signal: AbortSignal;
}): Promise<ApprovalCodeLookup> {
  const fetcher = args.fetch ?? ((input: string, init?: RequestInit) => fetch(input, init));
  const base = args.directory.replace(/\/+$/, "");
  const probeSignal = AbortSignal.any([args.signal, AbortSignal.timeout(APPROVE_PROBE_TIMEOUT_MS)]);
  try {
    const response = await fetcher(`${base}/device/approve?user_code=${encodeURIComponent(args.userCode)}`, {
      method: "GET",
      headers: { accept: "application/json", authorization: `Bearer ${args.token}` },
      redirect: "error",
      signal: probeSignal,
    });
    if (response.status === 404 || response.status === 410) return "gone";
    if (!response.ok) return "unknown";
    const body = await response.json().catch(() => null) as { status?: unknown } | null;
    if (body?.status === "pending" || body?.status === "started" || body?.status === "approved") return body.status;
    if (body?.status === "failed") return "gone";
    return "unknown";
  } catch {
    return "unknown";
  }
}

async function requestApprovalTicketWithRetry(args: {
  launchId: string;
  directory: string;
  userCode: string;
  readVerifiedToken: (forceRefresh: boolean) => Promise<{ kind: "token"; token: string } | { kind: "missing" } | { kind: "account_changed" } | { kind: "aborted" }>;
  isSameAccount: () => boolean;
  fetch?: CloudMachineCreatorDeps["fetch"];
  signal: AbortSignal;
  sleep: (ms: number) => Promise<void>;
  logger: Logger;
}): Promise<
  | { kind: "ticket"; url: string }
  | { kind: "browser_fallback" }
  | { kind: "spent" }
  | { kind: "ticket_lost" }
  | { kind: "account_changed" }
  | { kind: "aborted" }
> {
  const { launchId, directory, userCode, readVerifiedToken, isSameAccount, fetch, signal, sleep, logger } = args;
  const initialToken = await readVerifiedToken(false);
  if (initialToken.kind === "aborted") return { kind: "aborted" };
  if (initialToken.kind === "account_changed") return { kind: "account_changed" };
  if (initialToken.kind === "missing") {
    logger.warn("cloud_lane_launch.desktop_approval_skipped", { launchId, hasDirectory: true, hasToken: false });
    return { kind: "browser_fallback" };
  }

  const requestWith = (bearer: string) => tryRequestTicket({
    directory,
    token: bearer,
    userCode,
    ...(fetch ? { fetch } : {}),
    signal,
  });

  let outcome = await requestWith(initialToken.token);
  if (signal.aborted) return { kind: "aborted" };
  let retried = false;

  if (!outcome.ok && outcome.error instanceof CloudApprovalTicketError && outcome.error.status === 401) {
    const refreshed = await readVerifiedToken(true);
    if (refreshed.kind === "aborted") return { kind: "aborted" };
    if (refreshed.kind === "account_changed") return { kind: "account_changed" };
    if (refreshed.kind === "token") {
      retried = true;
      outcome = await requestWith(refreshed.token);
      if (signal.aborted) return { kind: "aborted" };
    }
  } else if (!outcome.ok && isPreClaimRetryableError(outcome.error)) {
    const err = outcome.error as CloudApprovalTicketError;
    logger.warn("cloud_lane_launch.desktop_approval_ticket_retry", { launchId, status: err.status, code: err.code });
    await sleep(TRANSIENT_TICKET_RETRY_DELAY_MS);
    if (signal.aborted) return { kind: "aborted" };
    if (!isSameAccount()) return { kind: "account_changed" };
    retried = true;
    outcome = await requestWith(initialToken.token);
    if (signal.aborted) return { kind: "aborted" };
  } else if (!outcome.ok && isAmbiguousTransportError(outcome.error)) {
    const err = outcome.error as CloudApprovalTicketError;
    logger.warn("cloud_lane_launch.desktop_approval_ticket_probe", { launchId, status: err.status, code: err.code });
    await sleep(TRANSIENT_TICKET_RETRY_DELAY_MS);
    if (signal.aborted) return { kind: "aborted" };
    if (!isSameAccount()) return { kind: "account_changed" };
    const codeState = await probeApprovalCodeState({ directory, token: initialToken.token, userCode, fetch, signal });
    if (signal.aborted) return { kind: "aborted" };
    if (!isSameAccount()) return { kind: "account_changed" };
    if (codeState === "approved" || codeState === "gone") return { kind: "spent" };
    if (codeState === "started") {
      logger.warn("cloud_lane_launch.desktop_approval_ticket_lost", { launchId });
      return { kind: "ticket_lost" };
    }
    if (codeState === "pending") {
      retried = true;
      outcome = await requestWith(initialToken.token);
      if (signal.aborted) return { kind: "aborted" };
    }
  }

  if (!outcome.ok) {
    const finalErr = outcome.error instanceof CloudApprovalTicketError ? outcome.error : null;
    logger.warn("cloud_lane_launch.desktop_approval_ticket_failed", {
      launchId,
      status: finalErr?.status ?? null,
      code: finalErr?.code ?? null,
      retried,
      error: getErrorMessage(outcome.error),
    });
    if (isSpentApprovalCodeError(outcome.error)) {
      return retried && (finalErr?.status === 409 || finalErr?.code === "already_used")
        ? { kind: "ticket_lost" }
        : { kind: "spent" };
    }
    return { kind: "browser_fallback" };
  }

  if (outcome.mode === "browser") {
    logger.warn("cloud_lane_launch.desktop_approval_ticket_unavailable", { launchId });
    return { kind: "browser_fallback" };
  }
  return { kind: "ticket", url: outcome.url };
}

/** Row detail copy while desktop owns a `needs_approval` device code. */
export function desktopApprovalJoinDetail(phase: DesktopApprovalPhase, computerName: string): string | null {
  if (phase === "needs_person") {
    return `Confirm in the window that opened to let "${computerName}" join your account.`;
  }
  if (phase === "closed") {
    return "Sign-in window closed before finishing. Waiting for a fresh code, or cancel and retry.";
  }
  if (phase === "timed_out") {
    return "Sign-in didn't finish in time. Waiting for a fresh code, or cancel and retry.";
  }
  return null;
}

export type DesktopApprovalController = {
  /** Reconciles the controller with the latest server launch snapshot and the owning account id that read it. */
  sync: (server: CloudLaunchRecord, ownerAccountId: string | null) => void;
  /** Remembered or active approval phase for `userCode`, or `null` if desktop never attempted it. */
  phaseFor: (userCode: string) => DesktopApprovalPhase | null;
  /** Clears active and remembered codes when a retry switches to a new computer. */
  reset: () => void;
  /** Aborts any in-flight ticket request or open approval window. */
  stop: () => void;
};

export function createDesktopApprovalController(args: {
  launchId: string;
  computerName: string;
  creator: Pick<CloudMachineCreatorDeps, "approveInWindow" | "directoryBaseUrl" | "getAccountToken" | "getAccountUserId" | "fetch">;
  logger: Logger;
  sleep: (ms: number) => Promise<void>;
  signal: AbortSignal;
  onUpdate: () => void;
}): DesktopApprovalController {
  const { launchId, computerName, creator, logger, sleep, signal, onUpdate } = args;
  let active: { userCode: string; controller: AbortController } | null = null;
  const phases = new Map<string, DesktopApprovalPhase>();

  const stop = (): void => {
    if (!active) return;
    active.controller.abort();
    active = null;
  };

  const reset = (): void => {
    stop();
    phases.clear();
  };

  const start = (userCode: string, ownerAccountId: string | null): void => {
    const openWindow = creator.approveInWindow;
    if (!openWindow || signal.aborted) return;
    stop();
    const controller = new AbortController();
    const onParentAbort = () => controller.abort();
    signal.addEventListener("abort", onParentAbort, { once: true });
    const run = { userCode, controller };
    active = run;
    phases.set(userCode, "running");

    const isActive = () => !controller.signal.aborted && active === run;
    const isSameAccount = (): boolean => {
      if (!ownerAccountId || !creator.getAccountUserId) return true;
      return creator.getAccountUserId() === ownerAccountId;
    };
    const transition = (phase: DesktopApprovalPhase) => {
      if (!isActive()) return;
      phases.set(userCode, phase);
      try {
        onUpdate();
      } catch (error) {
        logger.warn("cloud_lane_launch.desktop_approval_update_failed", { launchId, error: getErrorMessage(error) });
      }
    };
    let ticketClaimed = false;

    void (async () => {
      try {
        if (!isSameAccount()) {
          logger.warn("cloud_lane_launch.desktop_approval_account_changed", { launchId });
          transition("browser_fallback");
          return;
        }
        const directory = creator.directoryBaseUrl();
        if (!isActive()) return;
        if (!directory) {
          logger.warn("cloud_lane_launch.desktop_approval_skipped", { launchId, hasDirectory: false, hasToken: false });
          transition("browser_fallback");
          return;
        }
        const readVerifiedToken = async (
          forceRefresh: boolean,
        ): Promise<{ kind: "token"; token: string } | { kind: "missing" } | { kind: "account_changed" } | { kind: "aborted" }> => {
          if (!isSameAccount()) return { kind: "account_changed" };
          const token = await Promise.resolve()
            .then(() => creator.getAccountToken(forceRefresh ? { forceRefresh: true } : undefined))
            .catch((error: unknown) => {
              logger.warn("cloud_lane_launch.desktop_approval_token_failed", {
                launchId,
                forceRefresh,
                error: getErrorMessage(error),
              });
              return null;
            });
          if (!isActive()) return { kind: "aborted" };
          if (!isSameAccount()) return { kind: "account_changed" };
          if (!token) return { kind: "missing" };
          const subject = jwtSubject(token);
          if (ownerAccountId && subject && subject !== ownerAccountId) return { kind: "account_changed" };
          return { kind: "token", token };
        };

        const ticket = await requestApprovalTicketWithRetry({
          launchId,
          directory,
          userCode,
          readVerifiedToken,
          isSameAccount,
          fetch: creator.fetch,
          signal: controller.signal,
          sleep,
          logger,
        });
        if (!isActive() || ticket.kind === "aborted") return;
        if (ticket.kind === "account_changed") {
          logger.warn("cloud_lane_launch.desktop_approval_account_changed", { launchId });
          transition("browser_fallback");
          return;
        }
        if (ticket.kind === "browser_fallback") {
          transition("browser_fallback");
          return;
        }
        if (ticket.kind === "ticket_lost") {
          ticketClaimed = true;
          transition("timed_out");
          return;
        }
        if (ticket.kind === "spent") {
          // Already claimed on another device or expired/rotated: suppress any dead manual link
          // and refresh progress cadence while the next poll sees `joined` or a fresh code.
          ticketClaimed = true;
          transition("running");
          return;
        }
        ticketClaimed = true;
        const outcome = await Promise.resolve()
          .then(() => openWindow({
            url: ticket.url,
            mode: "ticket",
            title: `Sign in ${computerName}`,
            signal: controller.signal,
            onNeedsPerson: () => transition("needs_person"),
          }))
          .catch((error: unknown) => {
            logger.warn("cloud_lane_launch.desktop_approval_window_failed", { launchId, error: getErrorMessage(error) });
            return "closed" as const;
          });
        if (!isActive()) return;
        if (outcome === "signed_in") {
          logger.info("cloud_lane_launch.desktop_approval_signed_in", { launchId });
          transition("running");
        } else if (outcome === "timed_out") {
          logger.warn("cloud_lane_launch.desktop_approval_ended", { launchId, outcome });
          transition("timed_out");
        } else if (outcome !== "cancelled") {
          logger.warn("cloud_lane_launch.desktop_approval_ended", { launchId, outcome });
          transition("closed");
        }
      } catch (error) {
        logger.warn("cloud_lane_launch.desktop_approval_failed", { launchId, error: getErrorMessage(error) });
        transition(ticketClaimed ? "closed" : "browser_fallback");
      } finally {
        signal.removeEventListener("abort", onParentAbort);
        if (active === run) active = null;
      }
    })();
  };

  const sync = (server: CloudLaunchRecord, ownerAccountId: string | null): void => {
    if (server.state === "needs_approval" && server.approval?.userCode) {
      const code = server.approval.userCode;
      if (active && active.userCode !== code) stop();
      if (!active && creator.approveInWindow && !phases.has(code)) {
        start(code, ownerAccountId);
      }
    } else {
      stop();
    }
  };

  return {
    sync,
    phaseFor: (userCode) => phases.get(userCode) ?? null,
    reset,
    stop,
  };
}
