import { ACCOUNT_VAULT_PROVIDER_KEYS_LIST } from "../../../shared/types/accountVault";
import type { WhereScope } from "../../../shared/whereScope";
import {
  createAccountStoreResultHelpers,
  type AccountStoreResult,
  type AccountStoreWriteOptions,
} from "../../../shared/types/accountStore";
import { isUnsupportedAdeActionError } from "../../../shared/codedError";
import { isRecord } from "../../../shared/guards";
import { BRAND } from "../../../shared/brand";
import type { AccountFailureCause } from "../../../shared/sentry/isolatedFailures";
import {
  REMOTE_SERVICE_PATTERN,
  isRemoteRuntimeConnectionError,
  isRemoteServiceMethodFailure,
} from "../../../shared/runtimeErrors";
import { reportDesktopFailure } from "../../sentry/desktopFailure";
import { isInCapturedIpcCall } from "../../sentry/ipcCallScope";

/** An older brain's answer to a machine method it does not have. */
const MACHINE_ROUTE_MISSING = /\bMethod not found\b|is unavailable in this runtime/i;

/** The local brain's answer when it has no store for the domain (a brain with sync off). */
const DOMAIN_UNAVAILABLE = /^Domain '(?:account_settings|account_vault)' is unavailable in this runtime\.$/;
/** The call stopped before dispatch: the brain did not know or did not register the project. */
const PROJECT_REGISTRATION = new RegExp(
  String.raw`Unknown projectId: project_[0-9a-f]+|^${REMOTE_SERVICE_PATTERN} method projects\.add failed[\s(:]|did not return a project record`,
  "i",
);
const RUNTIME_MODES = ["primary", "isolated", "app_fallback"] as const;

// RuntimeRpcClient rebuilds a plain Error. The same -32603 code covers
// ordinary service replies, the projectless vault guard and runtime faults.
const MACHINE_VAULT_REPLY = new RegExp(
  String.raw`^${REMOTE_SERVICE_PATTERN} method accountVault\.call failed \(code (-32603|-32010)\): `,
);
const VAULT_READ_REFUSAL = `With no project, account_vault.get reaches only the ${BRAND.CLOUD_NAME} items Settings uses, MCP server credentials, native provider keys, and a repository's Linear and Jira connections.`;

function machineVaultReadCause(message: string): AccountFailureCause {
  const wrapper = MACHINE_VAULT_REPLY.exec(message);
  if (!wrapper) return "brain_reply";
  if (wrapper[1] === "-32010") return "policy_denied";
  const reply = message.slice(wrapper[0].length);
  if (reply === VAULT_READ_REFUSAL) return "vault_scope_refused";
  // A service error could quote the redaction sentence. Require the matching
  // reference from the wire details too. Neither value leaves this process.
  const fault = /^Internal error in accountVault\.call \(ref ([0-9a-f]{8})\) Details: /.exec(reply);
  if (!fault || reply.length > 4096) return "brain_reply";
  const details: unknown = JSON.parse(reply.slice(fault[0].length));
  return isRecord(details) && details.errorId === fault[1] ? "runtime_fault" : "brain_reply";
}

/**
 * Where a failed account call stopped, as one fixed word for the failure
 * report. Only the word leaves: no text, code, method name or id.
 */
function failureCause(
  error: unknown, message: string,
): AccountFailureCause {
  const replied = typeof (error as { rpcCode?: unknown } | null)?.rpcCode === "number";
  if (replied && DOMAIN_UNAVAILABLE.test(message)) return "domain_unavailable";
  if (PROJECT_REGISTRATION.test(message)) return "project_registration";
  // A reply of the brain can quote a transport sentence, so the reply wins.
  if (replied || isRemoteServiceMethodFailure(message)) return "brain_reply";
  if (
    isRemoteRuntimeConnectionError(message)
    || /service socket did not become available/i.test(message)
    || (error instanceof Error && error.name === "LocalRuntimeCompatibilityError")
  ) return "connection";
  return "other";
}

type ActionRequest = {
  domain: string;
  action: string;
  args?: Record<string, unknown>;
  argsList?: unknown[];
};

/**
 * The longest this machine waits for the brain to answer one account-store
 * call before it answers for itself.
 *
 * Every method the brain serves for this family is local file work — the
 * machine's own cache is the fast path and only `sync` ever touches the relay
 * — so a couple of seconds is already far more than any of them should need.
 * Without a bound the wait ran all the way to the renderer's 30-second IPC
 * timer, which is how a stalled runtime turned a theme preference into
 * `IPC handler for 'ade.accountSettings.sync' timed out after 30000ms` for six
 * users across 1.2.104–1.2.107. The value matches the bound the machine-read
 * path already uses for the same shape (a machine-level read borrowed from a
 * booted project scope) and sits far enough under that IPC timer to leave room
 * for project setup, the transport and result delivery.
 *
 * Giving up on the wait does not cancel the brain's work: a JSON-RPC timeout
 * drops the caller's pending entry and the daemon runs the handler to the end,
 * so a `sync` that outlives this bound still flushes its queue and persists its
 * cursor. That is also what makes the same bound safe on the write path — the
 * local LWW row and its queue entry are written before the relay is involved
 * at all, and a mutation the daemon never received is one the caller still
 * holds locally and retries.
 */
export const ACCOUNT_ACTION_TIMEOUT_MS = 8_000;

/**
 * `sync` is the one action that is network work: it uploads this machine's
 * queue and pulls up to `MAX_PULL_PAGES` relay pages, after the brain may have
 * had to connect. On a slow link that routinely outlives the 8s bound above,
 * so every sync answered "unavailable" and the caller never learned it had
 * synced. This budget is still under the renderer's 30-second IPC timer, so the
 * ordinary unavailable answer lands before the opaque IPC timeout does.
 */
export const ACCOUNT_ACTION_SYNC_TIMEOUT_MS = 25_000;

/** The deadline fired: the brain did not answer, which is not a brain error. */
class AccountActionDeadlineError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`The background service did not answer within ${timeoutMs}ms.`);
    this.name = "AccountActionDeadlineError";
  }
}

/**
 * `work`'s value, or a rejection once `timeoutMs` pass. The timer never keeps
 * the process alive.
 *
 * Both handlers are attached up front, so a rejection that arrives after the
 * deadline is still handled here rather than surfacing as an unhandled one.
 */
function withDeadline<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new AccountActionDeadlineError(timeoutMs)),
      Math.max(1, timeoutMs),
    );
    timer.unref?.();
    work.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

export type AccountActionPool = {
  callActionForRoot(
    rootPath: string,
    request: ActionRequest,
  ): Promise<{ result: unknown }>;
  /** A machine-level brain method, for a bridge with `machineMethod`. */
  callSync?(method: string, params?: Record<string, unknown>): Promise<unknown>;
  /** The brain in use, for the failure report. Must be a plain read with no probe. */
  runtimeMode?(): string;
};

export type AccountActionBridgeOptions<TRow> = {
  /** The account action domain served by the brain. */
  domain: string;
  /** The ordinary result returned when the brain cannot be reached. */
  unavailableMessage: string;
  /** The local runtime pool, or null when desktop runs without a brain. */
  getPool: () => AccountActionPool | null | undefined;
  /** Any booted project root that can reach the machine store. */
  getRootPath: () => string | null;
  /**
   * The brain's machine-level method for this domain (`accountVault.call`),
   * used when no project is booted: the store is the machine's, not a
   * project's. Without one, no booted project means unavailable.
   */
  machineMethod?: string;
  /** The scope that `list` sends to `machineMethod` instead of the caller's scope. */
  machineListScope?: string;
  logger?: { debug?(message: string, meta?: Record<string, unknown>): void };
  /** Decode one row and return null for an invalid wire value. */
  decodeRow: (value: unknown) => TRow | null;
  /** The message returned when the store rejects a mutation. */
  rejectedMessage?: string;
};

type CallOptions = AccountStoreWriteOptions & {
  /** Treat a bare false action result as a rejected write. */
  rejectFalse?: boolean;
  /** Optional settings value observed by the writer before editing. */
  expectedValue?: unknown;
  /** Device id allowed to rotate a vaulted refresh grant. */
  refreshOwner?: string | null;
  /** The vault revision a write replaces; see `AccountVaultWriteOptions`. */
  expectedRevision?: string;
  /** Computer sync scope for vault items (null clears restriction). */
  where?: WhereScope | null;
};

function writeOptionsArg(callOptions: CallOptions): Record<string, unknown> | undefined {
  const extra: Record<string, unknown> = {};
  if (callOptions.expectedAccountUserId !== undefined) {
    extra.expectedAccountUserId = callOptions.expectedAccountUserId;
  }
  if (callOptions.expectedValue !== undefined) extra.expectedValue = callOptions.expectedValue;
  if (callOptions.refreshOwner !== undefined) {
    extra.refreshOwner = callOptions.refreshOwner;
  }
  if (callOptions.expectedRevision !== undefined) {
    extra.expectedRevision = callOptions.expectedRevision;
  }
  if (callOptions.where !== undefined) {
    extra.where = callOptions.where;
  }
  return Object.keys(extra).length > 0 ? extra : undefined;
}

/** The brain answers `{ domain, action, result }`; older paths answer bare. */
function unwrap(raw: unknown): unknown {
  return isRecord(raw) && typeof raw.domain === "string" && "result" in raw
    ? raw.result
    : raw;
}

export function createAccountActionBridge<TRow>(options: AccountActionBridgeOptions<TRow>) {
  const { unavailable, rejected } = createAccountStoreResultHelpers({
    unavailableMessage: options.unavailableMessage,
    rejectedMessage: options.rejectedMessage
      ?? "The account store rejected this write because account ownership changed.",
  });

  const call = async <T>(
    action: string,
    argsList: unknown[],
    decode: (raw: unknown) => T,
    callOptions: CallOptions = {},
  ): Promise<AccountStoreResult<T>> => {
    let viaMachineMethod = false;
    const delegated = isInCapturedIpcCall();
    let pool: AccountActionPool | null | undefined;
    try {
      pool = options.getPool();
      if (!pool) return unavailable<T>();
      const extra = writeOptionsArg(callOptions);
      const fullArgsList = extra ? [...argsList, extra] : argsList;
      const rootPath = options.getRootPath();
      const { machineMethod } = options;
      let send: Promise<unknown>;
      if (rootPath) {
        send = pool.callActionForRoot(rootPath, { domain: options.domain, action, argsList: fullArgsList })
          .then((response) => response?.result);
      } else if (machineMethod && pool.callSync) {
        viaMachineMethod = true;
        send = pool.callSync(machineMethod, {
          action,
          argsList: action === "list" && options.machineListScope ? [options.machineListScope] : fullArgsList,
        });
      } else {
        return unavailable<T>();
      }
      const raw = unwrap(await withDeadline(
        send,
        action === "sync" || action === "setWhere" ? ACCOUNT_ACTION_SYNC_TIMEOUT_MS : ACCOUNT_ACTION_TIMEOUT_MS,
      ));
      if (callOptions.rejectFalse && raw === false) return rejected<T>();
      return { ok: true, value: decode(raw) };
    } catch (error) {
      // A brain that did not answer in time is the same ordinary answer as one
      // that is not there at all: this machine keeps its local copy and syncs
      // later. It is not a failure of the write, so it must not read as one.
      if (error instanceof AccountActionDeadlineError) {
        options.logger?.debug?.(`${options.domain}.call_timed_out`, {
          action,
          timeoutMs: error.timeoutMs,
        });
        return unavailable<T>();
      }
      const message = error instanceof Error ? error.message : String(error ?? "");
      options.logger?.debug?.(`${options.domain}.call_failed`, { action, error: message });
      // A brain without the machine route (an older one, or one with account
      // sync off) is the same "no brain to ask" as no project: the ordinary
      // answer, not its internal text.
      // A brain with accountVault.call but without the provider list scope
      // rejects this read. Keep the unavailable result, never an empty list.
      const unsupportedKeyList = options.domain === "account_vault" && action === "list"
        && options.machineListScope === ACCOUNT_VAULT_PROVIDER_KEYS_LIST
        && message.endsWith("Choose the account scope to list MCP server credentials, or a repository to list its connections.");
      if (viaMachineMethod && (unsupportedKeyList || isUnsupportedAdeActionError(error) || MACHINE_ROUTE_MISSING.test(message))) {
        return unavailable<T>();
      }
      // A project action outside captured IPC is already reported by the host.
      // The machine method has no action reporter, and neither route throws on to IPC.
      if ((delegated || viaMachineMethod) && (options.domain === "account_settings" || options.domain === "account_vault")) {
        let mode: string | undefined;
        let cause: ReturnType<typeof failureCause> = "other";
        try {
          cause = failureCause(error, message);
          mode = pool?.runtimeMode?.();
          if (cause === "brain_reply" && viaMachineMethod && options.domain === "account_vault" && action === "get") {
            cause = machineVaultReadCause(message);
          }
        } catch {
          // Keep the last known cause even if the mode or wire details were unreadable.
        }
        reportDesktopFailure(options.domain, action, error, {
          route: viaMachineMethod ? "machine" : "project", outcome: "unavailable",
          runtime_mode: RUNTIME_MODES.find((known) => known === mode),
          cause,
        });
      }
      return {
        ok: false,
        unavailable: true,
        message: message || options.unavailableMessage,
      };
    }
  };

  return {
    async list(scope?: string | null): Promise<AccountStoreResult<TRow[]>> {
      return await call(
        "list",
        scope ? [scope] : [],
        (raw) => (Array.isArray(raw)
          ? raw.map(options.decodeRow).filter((row): row is TRow => row !== null)
          : []),
      );
    },

    call,
  };
}
