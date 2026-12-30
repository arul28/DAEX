/**
 * Connection pool for ACP agent processes.
 *
 * Only launches without chat-scoped environment or leases can share a
 * process across sessions. Private launches also key on the session token.
 *
 * Three rules come from `droidSdkPool.ts` and `piSdkPool.ts` and are kept:
 *
 * - A generation counter guards release. A caller that releases a stale
 *   generation must not tear down the connection that replaced it.
 * - A dead process is never handed out. The entry is dropped and rebuilt.
 * - Concurrent acquisitions of the same key share one in-flight build.
 *
 * Two rules are new here:
 *
 * - **Idle time to live.** The last release starts a timer instead of an
 *   immediate kill for reusable processes. Reacquiring the same key inside
 *   that window cancels the timer.
 * - **One process per session.** A dialect whose close style is `kill_process`
 *   ends a chat by ending its process. Sharing
 *   would make one chat's close kill another chat's session. Such a dialect
 *   gets a private key per session and no idle window.
 */

import { createHash } from "node:crypto";
import type { Logger } from "../../logging/logger";
import { isPathInside } from "../../shared/pathCompare";
import {
  createAcpConnection,
  initializeAcpConnection,
  type AcpConnection,
} from "./acpConnection";
import { trackAntigravityExit } from "../antigravityChatHome";
import type { AcpDialect, AcpSpawnPlan } from "./acpHostTypes";

/** How long an unused connection stays warm before the pool ends it. */
export const ACP_IDLE_TTL_MS = 60_000;

export type AcpPoolKeyParts = {
  providerId: string;
  cwd: string;
  envHash: string;
  /**
   * Hash of the command and its arguments.
   *
   * This is not decoration. Some providers take the model and the reasoning
   * effort as process-global spawn flags: Grok uses `-m` and
   * `--reasoning-effort`, which `session/new` cannot override. Without the argument hash, two chats on different models
   * would share one process and the second chat would silently run on the
   * first chat's model.
   */
  invocationHash: string;
  /** Makes the key private to one DAEX chat, including warm reconnects. */
  privateToken?: string | null;
  /**
   * The provider's login generation (`providerLoginGeneration`). A sign-in
   * that changed (applied on a cloud computer, or a new sign-in here) bumps
   * it, so a new acquire never gets a process that started on the older login
   * while a running turn still holds that one.
   */
  loginGeneration?: number;
};

/**
 * Hash the environment entries that change agent behavior.
 *
 * Hashing the whole environment would make every process share nothing,
 * because ADE sets per-chat variables that do not change how the agent runs.
 * The caller passes only the keys that matter for the dialect.
 */
export function hashPoolEnv(env: NodeJS.ProcessEnv, keys: readonly string[]): string {
  const hash = createHash("sha256");
  for (const key of [...keys].sort()) {
    hash.update(key);
    hash.update("\u0000");
    hash.update(env[key] ?? "");
    hash.update("\u0000");
  }
  return hash.digest("hex").slice(0, 16);
}

/** Hash the executable and its arguments. See `invocationHash`. */
export function hashSpawnInvocation(plan: Pick<AcpSpawnPlan, "command" | "args">): string {
  const hash = createHash("sha256");
  hash.update(plan.command);
  for (const arg of plan.args) {
    hash.update("\u0000");
    hash.update(arg);
  }
  return hash.digest("hex").slice(0, 16);
}

/** Scout and child environments are torn down on last release. */
const SCOUT_OR_CHILD_PRIVATE_ENV_KEYS = [
  "ADE_PARENT_CHAT_SESSION_ID",
  "DAEX_PARENT_CHAT_SESSION_ID",
  "ADE_SPAWN_KIND",
  "DAEX_SPAWN_KIND",
  "ADE_BOT_SUBJECT_ID",
  "DAEX_BOT_SUBJECT_ID",
] as const;

export function envRequiresPrivateAcpProcess(env: NodeJS.ProcessEnv | undefined): boolean {
  if (!env) return false;
  return SCOUT_OR_CHILD_PRIVATE_ENV_KEYS.some((key) => {
    const value = env[key];
    return typeof value === "string" && value.trim().length > 0;
  });
}

export function requiresPrivateAcpProcess(
  args: Pick<AcquireAcpConnectionArgs, "dialect" | "privateProcess" | "spawnPlan">,
): boolean {
  return args.dialect.oneProcessPerSession
    || (args.dialect.providerId === "antigravity" && Boolean(args.spawnPlan.cliDir))
    || args.privateProcess === true
    || envRequiresPrivateAcpProcess(args.spawnPlan.env);
}

export function buildAcpPoolKey(parts: AcpPoolKeyParts): string {
  const base = `${parts.providerId}:${parts.cwd}:${parts.envHash}:${parts.invocationHash}:g${parts.loginGeneration ?? 0}`;
  return parts.privateToken ? `${base}:${parts.privateToken}` : base;
}

export type AcpPooledConnection = {
  connection: AcpConnection;
  generation: number;
  poolKey: string;
  /**
   * Release this lease. Idempotent. `keepWarm: false`: the process hangs, so
   * no later lease gets it. It ends now, or with the last chat that holds it.
   */
  release: (options?: { keepWarm?: boolean }) => void;
  /** End the process now, whatever the reference count says. */
  evict: (reason: string) => void;
};

type PoolEntry = {
  /** Where the pool keeps it: its lease key, or its own once it is retired. */
  poolKey: string;
  providerId: string;
  cwd: string;
  connection: AcpConnection;
  generation: number;
  loginGeneration: number;
  refCount: number;
  idleTimer: NodeJS.Timeout | null;
  idleTtlMs: number;
};

export type AcpSessionPool = {
  acquire(args: AcquireAcpConnectionArgs): Promise<AcpPooledConnection>;
  /** Number of live entries. Diagnostics and tests. */
  size(): number;
  /** True when the key currently holds a live connection. */
  has(poolKey: string): boolean;
  /** End every connection. Call on shutdown. */
  disposeAll(reason: string, options?: { immediate?: boolean }): void;
  /**
   * End every pooled connection whose working directory is inside
   * `workspacePath` (lane delete or archive/reclaim). Returns how many ended.
   */
  evictForWorkspace(workspacePath: string, reason?: string, options?: { immediate?: boolean }): number;
  /** Login changes retire leased processes on release. Routine idle cleanup leaves them alone. */
  disposeIdle(providerId: string | null, reason: string, options?: { expireLeased?: boolean; beforeGeneration?: number }): number;
};

export type AcquireAcpConnectionArgs = {
  dialect: AcpDialect;
  spawnPlan: AcpSpawnPlan;
  /**
   * Environment keys that must match for two chats to share a process. The
   * dialect's config home and any model or effort flag belong here.
   */
  poolEnvKeys: readonly string[];
  /**
   * Unique per DAEX chat. Scopes launches with chat environment, private
   * leases or a dialect that requires one process per session.
   */
  sessionToken: string;
  /** Keep this process private to `sessionToken` even on a pooled dialect. */
  privateProcess?: boolean;
  logger?: Logger;
  idleTtlMs?: number;
  handshakeTimeoutMs?: number;
  /** Test seam, forwarded to `createAcpConnection`. */
  spawnOverride?: Parameters<typeof createAcpConnection>[0]["spawnOverride"];
  /** See `AcpPoolKeyParts.loginGeneration`. */
  loginGeneration?: number;
};

export function createAcpSessionPool(): AcpSessionPool {
  const entries = new Map<string, PoolEntry>();
  const building = new Map<string, Promise<PoolEntry>>();
  let generationCounter = 0;

  const dropEntry = (entry: PoolEntry, reason: string, options?: { immediate?: boolean }) => {
    if (entries.get(entry.poolKey) !== entry) return;
    entries.delete(entry.poolKey);
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.connection.dispose(reason, options);
  };

  /** No new lease gets this process, and it ends with its last one. The chats on it go on. */
  const retireEntry = (entry: PoolEntry) => {
    entries.delete(entry.poolKey);
    entry.poolKey = `retired:${entry.generation}`;
    entry.idleTtlMs = 0;
    entries.set(entry.poolKey, entry);
  };

  const startIdleTimer = (entry: PoolEntry) => {
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    if (entry.idleTtlMs <= 0) {
      dropEntry(entry, "idle, no warm window");
      return;
    }
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null;
      if (entry.refCount > 0) return;
      dropEntry(entry, "idle time to live elapsed");
    }, entry.idleTtlMs);
    entry.idleTimer.unref?.();
  };

  const lease = (entry: PoolEntry): AcpPooledConnection => {
    entry.refCount += 1;
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    let released = false;
    return {
      connection: entry.connection,
      generation: entry.generation,
      poolKey: entry.poolKey,
      release: (options) => {
        if (released) return;
        released = true;
        // A stale release must not touch the connection that replaced this one.
        if (entries.get(entry.poolKey) !== entry) return;
        entry.refCount = Math.max(0, entry.refCount - 1);
        if (options?.keepWarm === false) retireEntry(entry);
        if (entry.refCount === 0) startIdleTimer(entry);
      },
      evict: (reason: string) => {
        released = true;
        dropEntry(entry, reason);
      },
    };
  };

  const build = async (poolKey: string, args: AcquireAcpConnectionArgs): Promise<PoolEntry> => {
    const connection = createAcpConnection({
      dialect: args.dialect,
      spawnPlan: args.spawnPlan,
      logger: args.logger,
      spawnOverride: args.spawnOverride,
    });
    if (args.dialect.providerId === "antigravity" && args.spawnPlan.cliDir) {
      trackAntigravityExit(args.spawnPlan.cliDir, connection.waitForExit());
    }
    try {
      await initializeAcpConnection({
        connection,
        dialect: args.dialect,
        // Every session on a pooled chat process answers elicitations (`acpSession.ts`).
        advertiseElicitation: true,
        ...(args.handshakeTimeoutMs !== undefined ? { timeoutMs: args.handshakeTimeoutMs } : {}),
      });
    } catch (error) {
      connection.dispose("handshake failed", { intentional: false });
      throw error;
    }
    const isPrivate = requiresPrivateAcpProcess(args);
    generationCounter += 1;
    const entry: PoolEntry = {
      poolKey,
      providerId: args.dialect.providerId,
      cwd: args.spawnPlan.cwd,
      connection,
      generation: generationCounter,
      loginGeneration: args.loginGeneration ?? 0,
      refCount: 0,
      idleTimer: null,
      idleTtlMs: isPrivate ? 0 : args.idleTtlMs ?? ACP_IDLE_TTL_MS,
    };
    connection.onExit(() => {
      dropEntry(entry, "agent process exited");
    });
    entries.set(poolKey, entry);
    return entry;
  };

  return {
    acquire: async (args: AcquireAcpConnectionArgs) => {
      // ACP has no per-session shell environment. Keep the ID for CLI
      // lineage, and allow warm reconnects only for the same DAEX chat.
      const { env } = args.spawnPlan;
      // A warm chat can gain a parent. Its old shell lacks the new lineage.
      const privateToken = requiresPrivateAcpProcess(args)
        ? `private:${args.sessionToken}`
        : env.ADE_CHAT_SESSION_ID || env.DAEX_CHAT_SESSION_ID ? `session:${args.sessionToken}` : null;
      const poolKey = buildAcpPoolKey({
        providerId: args.dialect.providerId,
        cwd: args.spawnPlan.cwd,
        envHash: hashPoolEnv(args.spawnPlan.env, args.poolEnvKeys),
        invocationHash: hashSpawnInvocation(args.spawnPlan),
        privateToken,
        loginGeneration: args.loginGeneration ?? 0,
      });

      const STALE_INIT_RETRY_LIMIT = 2;
      for (let staleInitRetries = 0; ; staleInitRetries += 1) {
        const existing = entries.get(poolKey);
        if (existing?.connection.isAlive()) return lease(existing);
        if (existing) dropEntry(existing, "connection is not alive");

        let inFlight = building.get(poolKey);
        if (!inFlight) {
          inFlight = build(poolKey, args).finally(() => building.delete(poolKey));
          building.set(poolKey, inFlight);
        }
        const built = await inFlight;
        const current = entries.get(poolKey);
        // The connection may have died, or been evicted, while it was building.
        // Retry briefly rather than handing out a corpse, capped so a process
        // that exits immediately after initialize cannot spin forever.
        if (current === built && built.connection.isAlive()) return lease(built);
        if (staleInitRetries >= STALE_INIT_RETRY_LIMIT) {
          throw new Error(`${args.dialect.displayName} ACP connection exited immediately after initialization.`);
        }
      }
    },
    size: () => entries.size,
    has: (poolKey: string) => entries.get(poolKey)?.connection.isAlive() === true,
    disposeAll: (reason: string, options?: { immediate?: boolean }) => {
      for (const entry of [...entries.values()]) {
        dropEntry(entry, reason, options);
      }
      entries.clear();
    },
    evictForWorkspace: (workspacePath: string, reason = "workspace retired", options?: { immediate?: boolean }) => {
      let ended = 0;
      for (const entry of [...entries.values()]) {
        if (!isPathInside(entry.cwd, workspacePath)) continue;
        dropEntry(entry, reason, options);
        ended += 1;
      }
      return ended;
    },
    disposeIdle: (providerId, reason, options) => {
      let ended = 0;
      for (const entry of [...entries.values()]) {
        if (providerId !== null && entry.providerId !== providerId) continue;
        if (options?.beforeGeneration !== undefined && entry.loginGeneration >= options.beforeGeneration) continue;
        if (entry.refCount > 0) {
          if (options?.expireLeased) retireEntry(entry);
          continue;
        }
        dropEntry(entry, reason);
        ended += 1;
      }
      return ended;
    },
  };
}

/** Process-wide pool. W4 uses this instead of creating its own. */
export const acpSessionPool = createAcpSessionPool();
