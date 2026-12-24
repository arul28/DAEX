import path from "node:path";
import {
  DEFAULT_ADE_CLERK_ISSUER,
  DEFAULT_ADE_CLERK_JWKS_URL,
  DEFAULT_ADE_CLERK_OAUTH_CLIENT_ID,
  isClerkDevelopmentIssuer,
  isClerkDevelopmentOAuthClientId,
  officialAccountDirectoryUrlForIssuer,
  parseTrustedAccountDirectoryBaseUrl,
  shouldIgnoreDevelopmentAccountDirectoryUrl,
  shouldIgnoreDevelopmentClerkConfiguration,
  warnDevelopmentClerkIgnored,
} from "../../../../desktop/src/shared/accountDirectory";
import { EncryptedFileCredentialStore } from "../credentials/credentialStore";
import { createUnsavedSessionSpare } from "./accountUnsavedSession";
import { resolveMachineAdeLayout } from "../projects/machineLayout";
import { createSyncCloudRelayStore } from "../sync/syncCloudRelayStore";
import {
  createAccountAuthService,
  getSignedInAccountAccessToken,
  type AccountAuthService,
  type AccountOAuthConfig,
  type AccountRefreshBroker,
} from "./accountAuthService";
export { getSignedInAccountAccessToken };

export type AccountAttestationConfig = {
  issuer: string;
  jwksUrl: string;
  oauthClientId: string;
};

const sharedServices = new Map<string, AccountAuthService>();

function enforcePackagedOAuthConfig(
  env: NodeJS.ProcessEnv,
  config: AccountOAuthConfig,
): AccountOAuthConfig {
  if (
    !shouldIgnoreDevelopmentClerkConfiguration(env)
    || (!isClerkDevelopmentIssuer(config.issuer)
      && !isClerkDevelopmentOAuthClientId(config.clientId))
  ) {
    return config;
  }
  warnDevelopmentClerkIgnored();
  return {
    issuer: DEFAULT_ADE_CLERK_ISSUER,
    clientId: DEFAULT_ADE_CLERK_OAUTH_CLIENT_ID,
  };
}

function enforcePackagedAttestationConfig(
  env: NodeJS.ProcessEnv,
  config: AccountAttestationConfig,
): AccountAttestationConfig {
  if (
    !shouldIgnoreDevelopmentClerkConfiguration(env)
    || (!isClerkDevelopmentIssuer(config.issuer)
      && !isClerkDevelopmentIssuer(config.jwksUrl)
      && !isClerkDevelopmentOAuthClientId(config.oauthClientId))
  ) {
    return config;
  }
  warnDevelopmentClerkIgnored();
  return {
    issuer: DEFAULT_ADE_CLERK_ISSUER,
    jwksUrl: DEFAULT_ADE_CLERK_JWKS_URL,
    oauthClientId: DEFAULT_ADE_CLERK_OAUTH_CLIENT_ID,
  };
}

/**
 * The sign-in service this computer uses: `CLERK_*` in its environment, else
 * DAEX's own. The settings are the computer's, the same for every project.
 */
export function resolveAccountOAuthConfig(
  env: NodeJS.ProcessEnv = process.env,
): AccountOAuthConfig {
  const issuer = env.CLERK_ISSUER?.trim() ?? "";
  const clientId = env.CLERK_OAUTH_CLIENT_ID?.trim() ?? "";
  // An atomic pair: a partial custom pair must fail closed rather than
  // borrowing the missing half from ADE production.
  if (issuer || clientId) {
    return enforcePackagedOAuthConfig(env, { issuer, clientId });
  }
  return enforcePackagedOAuthConfig(env, {
    issuer: DEFAULT_ADE_CLERK_ISSUER,
    clientId: DEFAULT_ADE_CLERK_OAUTH_CLIENT_ID,
  });
}

export function resolveOfficialAccountDirectoryBaseUrl(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return officialAccountDirectoryUrlForIssuer(resolveAccountOAuthConfig(env).issuer);
}

export function getSharedAccountAttestationConfig(
  env: NodeJS.ProcessEnv = process.env,
): AccountAttestationConfig {
  const issuer = env.CLERK_ISSUER?.trim() ?? "";
  const jwksUrl = env.CLERK_JWKS_URL?.trim() ?? "";
  const oauthClientId = env.CLERK_OAUTH_CLIENT_ID?.trim() ?? "";
  if (issuer || jwksUrl || oauthClientId) {
    return enforcePackagedAttestationConfig(env, {
      issuer,
      jwksUrl,
      oauthClientId,
    });
  }
  return enforcePackagedAttestationConfig(env, {
    issuer: DEFAULT_ADE_CLERK_ISSUER,
    jwksUrl: DEFAULT_ADE_CLERK_JWKS_URL,
    oauthClientId: DEFAULT_ADE_CLERK_OAUTH_CLIENT_ID,
  });
}

/**
 * The account server every client on this computer sends the account token to.
 * The one place that address comes from: `ADE_ACCOUNT_DIRECTORY_URL` in this
 * computer's environment (a self-hosted server), else DAEX's own. It is
 * checked here (`parseTrustedAccountDirectoryBaseUrl`), so no client can send
 * the token to an address that is not https (or this computer itself). Null
 * when the environment names an address that fails the check.
 */
export function getSharedAccountDirectoryBaseUrl(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const machineOverride = env.ADE_ACCOUNT_DIRECTORY_URL?.trim();
  if (!machineOverride) return resolveOfficialAccountDirectoryBaseUrl(env);
  if (shouldIgnoreDevelopmentAccountDirectoryUrl(machineOverride, env)) {
    warnDevelopmentClerkIgnored();
    return resolveOfficialAccountDirectoryBaseUrl(env);
  }
  return parseTrustedAccountDirectoryBaseUrl(machineOverride);
}

/**
 * This machine's directory identity, read from the same file the brain's
 * account publisher reads. The machine key IS the directory's primary key for
 * this machine, so a pairing grant bound to anything else would be spendable on
 * the wrong row — or on nothing at all.
 *
 * Never throws: an unreadable identity costs the grant path, never the sign-in.
 */
function readMachineKey(secretsDir: string): string | null {
  try {
    return createSyncCloudRelayStore({
      filePath: path.join(secretsDir, "sync-cloud-relay.json"),
    }).getMachineIdentity().machineKey.trim() || null;
  } catch {
    return null;
  }
}

/**
 * The process-wide refresh broker, or `null` when this process is the brain.
 *
 * Exactly one process on a machine may exchange the rotating refresh token.
 * The brain is that process. Every other one installs a broker here and asks
 * the brain instead, which is what removes the `invalid_grant` race by
 * construction rather than by timing. Today's installers:
 *   - desktop main, via `createBrainRefreshBroker` (accountBridge.ts), wired in
 *     `registerIpc.ts`;
 *   - every `ade …` command, via `installMachineBrainRefreshBroker` in `runCli`
 *     (cliRefreshBroker.ts) — except the `serve`/`runtime`/`brain` plans and
 *     `--headless`, which host the runtime rather than defer to it.
 * The installer puts a broker here even when no brain is listening. Its token
 * request probes the socket each time, so a brain started later is used while
 * a machine with no brain still safely keeps its local exchange.
 *
 * Deliberately module-level and late-bound: `getSharedAccountAuthService`
 * caches one service per secrets directory, so whoever asks first fixes that
 * service's options, and on desktop that can happen before the runtime pool
 * exists. Installing the broker separately means startup order cannot decide
 * whether a process refreshes locally.
 */
let sharedRefreshBroker: AccountRefreshBroker | null = null;

export function setSharedAccountRefreshBroker(broker: AccountRefreshBroker | null): void {
  sharedRefreshBroker = broker;
}

export function getSharedAccountRefreshBroker(): AccountRefreshBroker | null {
  return sharedRefreshBroker;
}

export function getSharedAccountAuthService(args: {
  secretsDir?: string;
  env?: NodeJS.ProcessEnv;
  logger?: {
    info(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
  };
} = {}): AccountAuthService {
  const secretsDir = path.resolve(args.secretsDir ?? resolveMachineAdeLayout().secretsDir);
  const existing = sharedServices.get(secretsDir);
  if (existing) return existing;

  const service = createAccountAuthService({
    credentialStore: new EncryptedFileCredentialStore({ secretsDir }),
    unsavedSessionSpare: createUnsavedSessionSpare(new EncryptedFileCredentialStore({
      secretsDir,
      credentialsPath: path.join(secretsDir, "account-unsaved-session.v1.enc"),
    }), (op, error) => {
      args.logger?.warn("account.unsaved_session_failed", { op, error: error instanceof Error ? error.message : String(error) });
    }),
    getOAuthConfig: () => resolveAccountOAuthConfig(args.env),
    getDeviceBridgeUrl: () => getSharedAccountDirectoryBaseUrl(args.env) ?? "",
    getMachineKey: () => readMachineKey(secretsDir),
    // Loaded lazily: both modules are large, and only a sign-in needs them.
    getMachineName: async () => {
      const [{ resolveDeviceDisplayNameSettled }, { publishedMachineName }] = await Promise.all([
        import("../sync/deviceRegistryService"),
        import("./accountMachinePublisherService"),
      ]);
      const env = args.env ?? process.env;
      return publishedMachineName(await resolveDeviceDisplayNameSettled(), env.ADE_PACKAGE_CHANNEL);
    },
    getRefreshBroker: () => sharedRefreshBroker,
    env: args.env ?? process.env,
    logger: args.logger,
  });
  sharedServices.set(secretsDir, service);
  return service;
}

/**
 * Shared Traffic Cop base URL + signed-in account credentials resolver for
 * Desktop main, Brain, and CLI callers. Never throws: `baseUrl` is null when no
 * directory URL is configured, and `auth` is null when the machine is signed
 * out or its token can't be read now (`signedIn` tells the two apart).
 */
export async function resolveSharedTrafficCopContext(args: {
  secretsDir?: string;
  env?: NodeJS.ProcessEnv;
  authService?: AccountAuthService;
  readMachineKey?: (secretsDir: string) => string | null;
} = {}): Promise<{
  baseUrl: string | null;
  auth: { accessToken: string; machineKey: string | null } | null;
  signedIn: boolean;
}> {
  const env = args.env ?? process.env;
  const secretsDir = path.resolve(args.secretsDir ?? resolveMachineAdeLayout(env).secretsDir);
  const baseUrl = getSharedAccountDirectoryBaseUrl(env);
  let signedIn = false;
  if (!baseUrl) return { baseUrl: null, auth: null, signedIn };
  try {
    const service = args.authService ?? getSharedAccountAuthService({ secretsDir, env });
    signedIn = service.getStatus().signedIn;
    if (!signedIn) return { baseUrl, auth: null, signedIn };
    const accessToken = await getSignedInAccountAccessToken(service);
    if (!accessToken) return { baseUrl, auth: null, signedIn };
    let machineKey: string | null = null;
    try {
      machineKey = args.readMachineKey ? args.readMachineKey(secretsDir) : readMachineKey(secretsDir);
    } catch {
      machineKey = null;
    }
    return { baseUrl, auth: { accessToken, machineKey }, signedIn };
  } catch {
    return { baseUrl, auth: null, signedIn };
  }
}
