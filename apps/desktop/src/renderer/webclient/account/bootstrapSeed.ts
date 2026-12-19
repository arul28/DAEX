import type { CloudAccountState, CloudInstance } from "../../../../../account-directory/src/cloud/contract";
import { parseAccountMachinesResultPayload } from "../../../shared/accountDirectory";
import { cloneConditionalCacheValue } from "../../../shared/conditionalEtagCache";
import type { AdeAccountMachinesResult } from "../../../shared/types/account";

/** How long startup `/cloud/bootstrap` seed data may warm cloudAccess/accountOnly before falling back to live reads. */
const BOOTSTRAP_CLOUD_SEED_TTL_MS = 30_000;

export type WebBootstrapCloudSeedData = {
  readonly access: { enabled: boolean; reason: string | null } | null;
  account: CloudAccountState | null;
  instances: CloudInstance[] | null;
  readonly instancesError: boolean;
};

type StoredBootstrapCloudSeed = WebBootstrapCloudSeedData & {
  readonly userId: string;
  readonly generation: number;
  readonly atMs: number;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function hasValidAccountHours(account: Record<string, unknown>): boolean {
  if (!isRecord(account.hours)) return false;
  return typeof account.hours.leftMilli === "number"
    && Number.isFinite(account.hours.leftMilli)
    && typeof account.hours.includedMilli === "number"
    && Number.isFinite(account.hours.includedMilli);
}

/**
 * Parse a `GET /cloud/bootstrap` payload (or a test stub's `/account/machines`
 * array shape) into `{ result, seed }` without pulling any runtime cloud
 * contract code into the signed-out entry bundle.
 */
export function parseBootstrapPayload(body: unknown): {
  result: AdeAccountMachinesResult;
  seed: WebBootstrapCloudSeedData | null;
} {
  if (isRecord(body) && isRecord(body.machines)) {
    const result = parseAccountMachinesResultPayload(body.machines);
    let seed: WebBootstrapCloudSeedData | null = null;
    if (isRecord(body.account)) {
      const blocked = body.account.blocked === true;
      const instancesError = body.instancesError === true;
      const instances = !instancesError && isRecord(body.instances) && Array.isArray(body.instances.data)
        ? body.instances.data.filter((item): item is CloudInstance => isRecord(item) && typeof item.id === "string")
        : null;
      const validAccount = hasValidAccountHours(body.account) ? body.account as CloudAccountState : null;
      seed = {
        // Only seed `access: enabled` when not blocked; a blocked account still
        // queries `/cloud/access` so it receives the server's exact `reason`.
        access: blocked ? null : { enabled: true, reason: null },
        account: validAccount,
        instances,
        instancesError,
      };
    }
    return { result, seed };
  }
  if (isRecord(body) && Array.isArray(body.machines)) {
    return { result: parseAccountMachinesResultPayload(body), seed: null };
  }
  return {
    result: { state: "unavailable", machines: [], message: "The machine directory returned unreadable data." },
    seed: null,
  };
}

/**
 * Account- and generation-scoped one-shot cache for startup `GET /cloud/bootstrap`
 * cloud data (`access`, `account`, `instances`). Cleared eagerly on sign-out,
 * account switch, session expiry, and cloud mutations.
 */
export class BootstrapCloudSeedStore {
  private seed: StoredBootstrapCloudSeed | null = null;

  clear(): void {
    this.seed = null;
  }

  store(data: WebBootstrapCloudSeedData, context: { userId: string; generation: number; nowMs: number }): void {
    this.seed = {
      ...data,
      userId: context.userId,
      generation: context.generation,
      atMs: context.nowMs,
    };
  }

  private current(context: { userId: string; generation: number; nowMs: number }): StoredBootstrapCloudSeed | null {
    const seed = this.seed;
    if (!seed) return null;
    if (
      seed.userId !== context.userId
      || seed.generation !== context.generation
      || context.nowMs - seed.atMs >= BOOTSTRAP_CLOUD_SEED_TTL_MS
    ) {
      this.seed = null;
      return null;
    }
    return seed;
  }

  peekAccess(context: { userId: string; generation: number; nowMs: number }): { enabled: boolean; reason: string | null } | null {
    const access = this.current(context)?.access ?? null;
    return access ? { ...access } : null;
  }

  /**
   * Non-destructive read of the startup bootstrap's `instances` list while still
   * fresh and un-invalidated, along with its capture timestamp so callers can
   * enforce their own shorter TTL without re-stamping stale startup state.
   */
  peekInstances(context: { userId: string; generation: number; nowMs: number }): {
    instances: CloudInstance[];
    atMs: number;
  } | null {
    const seed = this.current(context);
    if (!seed || seed.instancesError || !Array.isArray(seed.instances)) return null;
    return {
      instances: cloneConditionalCacheValue(seed.instances),
      atMs: seed.atMs,
    };
  }

  hasBundle(context: { userId: string; generation: number; nowMs: number }): boolean {
    const seed = this.current(context);
    return Boolean(seed && seed.account !== null);
  }

  consumeAccount(context: { userId: string; generation: number; nowMs: number }): CloudAccountState | null {
    const seed = this.current(context);
    if (!seed || seed.account === null) return null;
    const account = cloneConditionalCacheValue(seed.account);
    seed.account = null;
    return account;
  }

  consumeBundle(context: { userId: string; generation: number; nowMs: number }): {
    account: CloudAccountState;
    instances: CloudInstance[] | null;
    instancesError: boolean;
  } | null {
    const seed = this.current(context);
    if (!seed || seed.account === null) return null;
    const bundle = {
      account: cloneConditionalCacheValue(seed.account),
      instances: seed.instances ? cloneConditionalCacheValue(seed.instances) : null,
      instancesError: seed.instancesError,
    };
    seed.account = null;
    return bundle;
  }
}
