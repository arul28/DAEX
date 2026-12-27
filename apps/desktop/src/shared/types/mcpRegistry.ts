import type { McpRegistryServer, McpRegistryTransport, McpSecretField } from "../mcpRegistry";
import type { McpProjectAccess } from "../mcpProjectAccess";
import type { AccountStoreResult } from "./accountStore";

/**
 * The wire shapes of the MCP servers settings page, shared by main, preload
 * and the renderer.
 *
 * The rule for everything here: a secret VALUE crosses from the renderer to
 * main (the user typed it) and never comes back. Lists and status answers
 * carry names only.
 */

/** Where this computer and this project file their "switched off here" lists. */
export type McpRegistryContext = {
  /** The `all`-scope key of this computer's off list, or null before it has a device id. */
  deviceOffKey: string | null;
  /** This computer's account directory machine key, or null before it has one. */
  machineKey?: string | null;
  /** True when this process runs inside a DAEX Cloud computer (`isAdeCloudComputer()`). */
  isCloud?: boolean;
  /** The `repo:<remote>` scope of this project's off list, or null when it has no usable remote. */
  repoScope: string | null;
  /** Every canonical repository key (current origin + rename aliases) for this project. */
  projectKeys?: string[];
  /** Older addresses may carry restrictions, never positive selections. */
  unprovenProjectKeys?: string[];
  /** Account selections for this project, independent of credentials. */
  projectAccess?: McpProjectAccess;
  /**
   * The registry as this computer last saved it, read straight off its settings
   * cache: the same copy a chat launch reads. For showing the list when the
   * background service cannot be asked. Null when there is no cache to read.
   */
  cached: { servers: McpRegistryServer[]; off: { machine: string[]; project: string[] } } | null;
};

/** What this computer can and cannot run of a list of registry servers. */
export type McpRegistryCheck = {
  /** Vault keys (`mcpSecretVaultKey`) whose value this computer holds. */
  heldSecretKeys: string[];
  /** Names of `stdio` servers whose command was not found on this computer. */
  missingCommands: string[];
  /** HTTP / SSE servers with a browser sign-in, or that ask for one. Others are not listed. */
  signIns: McpServerSignIn[];
};

/** One server's browser sign-in. Never carries the token. */
export type McpServerSignIn = {
  server: string;
  /** `needed`: the server asks for a sign-in and ADE has none for it. */
  state: "needed" | "valid" | "expired";
  expiresAt: string | null;
};

/** The transports a remote server can speak: Streamable HTTP, or the older SSE. */
export type McpRemoteTransport = Exclude<McpRegistryTransport, "stdio">;

/**
 * What a real handshake with one HTTP / SSE server found: `initialize` and
 * `tools/list`, sent the way an agent sends them, with the headers and the
 * sign-in an agent would get. Never carries a header value or a token.
 */
export type McpConnectionCheck =
  | {
      state: "connected";
      /** The transport that answered. Differs from the saved one when the saved one was wrong. */
      transport: McpRemoteTransport;
      toolCount: number;
      /**
       * It let this client in without a sign-in but publishes an OAuth
       * sign-in for itself (RFC 9728 metadata). Never set once signed in.
       */
      signInOffered: boolean;
      /** How many of its tools say they need the sign-in (MCP `securitySchemes`); null when it does not say per tool. */
      toolsNeedingSignIn: number | null;
    }
  | { state: "needs-sign-in"; transport: McpRemoteTransport }
  | { state: "failed"; message: string };

/** A server's handshake as Settings gets it. */
export type McpServerConnection = { server: string; checkedAt: string } & (
  | Exclude<McpConnectionCheck, { state: "connected" }>
  | (Extract<McpConnectionCheck, { state: "connected" }> & {
      /**
       * An agent's tool call on this computer was turned away for a missing
       * sign-in since the last sign-in: reachable, but its tools are not
       * usable as it is.
       */
      turnedAway: boolean;
    })
);

/** What `mcpRegistry.connections` answers: each server's handshake, and the ones whose saved transport was corrected. */
export type McpRegistryConnections = { connections: McpServerConnection[]; repaired: string[] };

/** A provider CLI whose own config the scan reads: every chat provider. */
export type McpConfigProvider =
  | "claude" | "codex" | "copilot" | "cursor" | "opencode" | "droid" | "pi"
  | "muse" | "qwen" | "kimi" | "grok" | "devin" | "antigravity";

/** A server found in a provider's own config. Names only: no values. */
export type McpFoundServer = {
  name: string;
  transport: McpRegistryTransport;
  command?: string;
  args?: string[];
  url?: string;
  envNames: string[];
  headerNames: string[];
  /** Source of this definition. Older clients may coalesce matching names. */
  providers: McpConfigProvider[];
};

export type McpRegistryScan = {
  servers: McpFoundServer[];
  /** Names the scan saw but ADE cannot hold (a name or a shape it does not accept). */
  skipped: string[];
};

export type McpRegistrySecretRef = { server: string; connectionId?: string; field: McpSecretField; name: string };

export type McpRegistryResult<T> = AccountStoreResult<T>;

export type McpRegistryImportResult = McpRegistryResult<McpRegistryServer>;

/** A sign-in's answer. `cancelled` marks one stopped by Cancel or a newer sign-in. */
export type McpRegistrySignInResult =
  | McpRegistryResult<McpServerSignIn>
  | { ok: false; rejected: true; cancelled: true; message: string };
