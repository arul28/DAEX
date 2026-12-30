import { cloudCatalogOf, type CloudAccountState } from "../../../shared/adeCloud";
import { CloudApiError, createCloudApiClient } from "../../../shared/cloudApiClient";
import { createCloudChatLaunchHost, type CloudChatLaunchBridge, type CloudChatLaunchHostDeps } from "../../../shared/cloudChatLaunchHost";
import { normalizeGitRemoteIdentity } from "../../../shared/crossMachineHandoff";
import type {
  ChatLaunchCancelArgs,
  ChatLaunchCompleteClientArgs,
  ChatLaunchEvent,
  ChatLaunchIdArgs,
  ChatLaunchQueueMessageArgs,
  ChatLaunchSnapshot,
  OpenProjectBinding,
  ResumeCloudCliSignInArgs,
} from "../../../shared/types";
import { REMOTE_TARGET_NOT_FOUND_MESSAGE } from "../../../shared/types/remoteRuntime";
import { createBackoffPoller } from "../../../renderer/lib/backoffPoller";
import type { MachineConnector } from "../machines/machineConnector";
import { getErrorMessage } from "../shared/utils";
import type { CloudLaneLaunchDeps, RemoteBinding } from "./cloudLaneLaunchSteps";
import { launchFileName } from "./cloudLaunchFileCopies";

type FoundCloudLaunchDeps =
  & Pick<CloudLaneLaunchDeps, "creator" | "logger" | "emit" | "listProjects" | "resolveBinding" | "callChatAction" | "subscribeChatLaunchEvents" | "forgetMachineConnections">
  & Required<Pick<CloudLaneLaunchDeps, "uploadAttachment">>
  & {
    /** `cloudLaneLaunchService.ts` has it: a launch sent from this app. */
    isOwn: (launchId: string) => boolean;
    /** Reaches a machine of the account: in the background it wakes nothing and leaves alone what the person disconnected. */
    connectMachine: MachineConnector["connect"];
    /** Whether both name one repository of the account, renamed ones too. */
    sameRepository: CloudChatLaunchHostDeps["sameRepository"];
    /** Deletes this app's copies of the files that waited to go to the launch's computer. */
    dropFiles: (launchId: string) => void;
  };

/** A dropped event stream is opened again this often in a row; the host's own reads go on beside it. */
const RESUBSCRIBE_ATTEMPTS = 5;
const RESUBSCRIBE_MS = 5_000;

/** The project itself, for calls that ask by repository and by no copy of it. */
const projectPin = (projectOrigin: string): OpenProjectBinding =>
  ({ kind: "local", key: `origin:${projectOrigin}`, rootPath: "", displayName: "", gitOriginUrl: projectOrigin }) as OpenProjectBinding;

/**
 * The account's DAEX Cloud launches that this app did not send: from the web,
 * a phone, an agent or another computer. It follows them with the code of a
 * browser tab (`shared/cloudChatLaunchHost.ts`), so both show one launch the
 * same way. Its calls have the shape of `cloudLaneLaunchService.ts`'s, which
 * keeps every launch sent from this app.
 */
export function createFoundCloudLaunches(deps: FoundCloudLaunchDeps) {
  const { creator, logger } = deps;
  let account: CloudAccountState | null = null;
  let accountRead: Promise<void> | null = null;
  /** The account every launch held here belongs to. */
  let owner: string | null = null;
  /** The projects a window asked for since the app started. */
  const projects = new Set<string>();

  const remoteOf = (pin: OpenProjectBinding | null | undefined): RemoteBinding => {
    if (pin?.kind !== "remote") throw new Error("This launch isn't on a computer yet.");
    return pin;
  };
  const onComputer = async <T>(action: Parameters<CloudLaneLaunchDeps["callChatAction"]>[1], args: object, pin: OpenProjectBinding): Promise<T> =>
    await deps.callChatAction(remoteOf(pin), action, { args: { ...args } }) as T;

  const follow = (listener: (event: ChatLaunchEvent) => void, binding: RemoteBinding, onResync?: () => void): (() => void) => {
    let stopped = false;
    let attempts = 0;
    let unsubscribe: (() => void) | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const close = (): void => {
      stopped = true;
      if (timer) clearTimeout(timer);
      unsubscribe?.();
      unsubscribe = null;
    };
    const again = (): void => {
      unsubscribe = null;
      if (stopped || timer || attempts >= RESUBSCRIBE_ATTEMPTS) return;
      attempts += 1;
      timer = setTimeout(() => {
        timer = null;
        void open();
      }, RESUBSCRIBE_MS);
      timer.unref?.();
    };
    const open = async (): Promise<void> => {
      try {
        // The bridge resolves the target synchronously, before it returns a promise.
        const stop = await deps.subscribeChatLaunchEvents(binding, listener, again);
        if (stopped) return stop();
        unsubscribe = stop;
        attempts = 0;
        // A change between the last read and this stream never comes as an event.
        onResync?.();
      } catch (error) {
        if (stopped) return;
        const message = getErrorMessage(error);
        logger.info("cloud_found_launch.follow_failed", { error: message });
        // Only retire this stream. The host still checks the launch and can follow a replacement.
        if (message === REMOTE_TARGET_NOT_FOUND_MESSAGE) close();
        else again();
      }
    };
    void open();
    return close;
  };

  const brain: CloudChatLaunchBridge = {
    // A launch from this app is never this host's.
    start: () => Promise.reject(new Error("This launch isn't one that was found on the account.")),
    list: async () => [],
    get: (args, pin) => onComputer("getLaunch", args, pin),
    cancel: (args, pin) => onComputer("cancelLaunch", args, pin),
    retry: (args, pin) => onComputer("retryLaunch", args, pin),
    resumeCloudCliSignIn: (args, pin) => onComputer("resumeCloudCliSignIn", args, pin),
    startNow: (args, pin) => onComputer("startLaunchNow", args, pin),
    queueMessage: (args, pin) => onComputer("queueLaunchMessage", args, pin),
    completeClient: (args, pin) => onComputer("completeLaunchClient", args, pin),
    onEvent: (listener, pin, onResync) => follow(listener, remoteOf(pin), onResync),
  };

  const files: ReturnType<CloudChatLaunchHostDeps["files"]> = {
    // The server has the first message's files since the launch began.
    upload: async () => [],
    // This app's copies stay until the launch goes (`dropFiles`): a Retry on another computer sends them again.
    stage: (list, { sources }, binding) => Promise.all(list.map(async (file) => {
      if (file.type === "image-url") return file;
      const source = sources && Object.hasOwn(sources, file.path) ? sources[file.path] : null;
      const sourcePath = source?.kind === "local" ? source.sourcePath : file.path;
      const { path } = await deps.uploadAttachment(remoteOf(binding), { sourcePath, filename: launchFileName(file.path, sourcePath) });
      return { ...file, path };
    })),
  };

  /** Another account signed in, or this one signed out, in this app or in a terminal: nothing of the one before stays. */
  const checkAccount = (): void => {
    const now = creator.getAccountUserId?.() ?? null;
    if (now === owner) return;
    owner = now;
    account = null;
    accountRead = null;
    host.reset();
  };

  const host = createCloudChatLaunchHost({
    files: () => files,
    cloud: () => {
      checkAccount();
      const baseUrl = creator.directoryBaseUrl();
      return baseUrl ? createCloudApiClient({ baseUrl, accessToken: creator.getAccountToken, ...(creator.fetch ? { fetch: creator.fetch } : {}) }) : null;
    },
    computers: () => creator.client().then((client) => client.listInstances()).catch(() => null),
    connect: async (machineKey, options) => {
      const result = await deps.connectMachine(machineKey, options);
      if (result.ok) return result.address.kind === "remote" ? result.address.targetId : null;
      if (options.background) return null;
      throw new Error(result.message);
    },
    projectOn: async (targetId, projectOrigin, projectId) => {
      const project = (await deps.listProjects(targetId)).find((entry) =>
        entry.exists !== false && (!projectId || entry.projectId === projectId) && deps.sameRepository(normalizeGitRemoteIdentity(entry.gitOriginUrl), projectOrigin));
      return project ? await deps.resolveBinding(targetId, project.projectId, project.rootPath) : null;
    },
    brain,
    sameRepository: deps.sameRepository,
    samePin: (a, b) => a.key === b.key,
    catalog: () => {
      // The words of the first read come from the sizes this build knows.
      if (!account) {
        const asked = owner;
        accountRead ??= creator.client()
          .then((client) => client.getAccount())
          .then((read) => { if (owner === asked) account = read; })
          .catch((error: unknown) => logger.info("cloud_found_launch.sizes_read_failed", { error: getErrorMessage(error) }))
          .finally(() => { if (owner === asked) accountRead = null; });
      }
      return cloudCatalogOf(account);
    },
    createPoller: createBackoffPoller,
    noteFailure: (step, error) => logger.info("cloud_found_launch.step_failed", {
      step,
      code: error instanceof CloudApiError ? error.code : null,
      error: getErrorMessage(error),
    }),
    isElsewhere: deps.isOwn,
    onEvent: (event) => {
      if (event.type === "launch-removed") deps.dropFiles(event.launchId);
      else if (event.launch.phase === "cancelled") deps.dropFiles(event.launch.launchId);
      deps.emit(event);
    },
    onComputerDeleted: (computer) => {
      try {
        deps.forgetMachineConnections?.(computer);
      } catch (error) {
        logger.warn("cloud_found_launch.connection_left", { error: getErrorMessage(error) });
      }
    },
  });

  const look = async (projectOrigin: string): Promise<void> => {
    const asked = owner;
    if (!await creator.getAccountToken().catch(() => null)) return;
    checkAccount();
    if (owner === asked) await host.find(projectPin(projectOrigin));
  };

  const { chatLaunch } = host;
  /** Known launches are asked for by their id alone. */
  const noPin = projectPin("");
  return {
    owns: (launchId: string): boolean => {
      checkAccount();
      return host.owns(launchId);
    },
    /** This project's launches that are known now. A look on the account runs beside it: what it finds comes as events. */
    list: (projectOrigin: string): ChatLaunchSnapshot[] => {
      checkAccount();
      projects.add(projectOrigin);
      void look(projectOrigin);
      return host.held(projectPin(projectOrigin));
    },
    /** The person came back to the app, or the account changed: another device can have started one meanwhile. */
    lookAgain: (): void => {
      checkAccount();
      for (const projectOrigin of projects) void look(projectOrigin);
    },
    get: (args: ChatLaunchIdArgs) => chatLaunch.get(args, noPin),
    cancel: (args: ChatLaunchCancelArgs) => chatLaunch.cancel(args, noPin),
    retry: (args: ChatLaunchIdArgs) => chatLaunch.retry(args, noPin),
    resumeCloudCliSignIn: (args: ResumeCloudCliSignInArgs, pin: OpenProjectBinding) => {
      checkAccount();
      return chatLaunch.resumeCloudCliSignIn!(args, pin);
    },
    startNow: (args: ChatLaunchIdArgs) => chatLaunch.startNow(args, noPin),
    queueMessage: (args: ChatLaunchQueueMessageArgs, localCopies: Record<string, string>) => chatLaunch.queueMessage(
      args,
      noPin,
      Object.fromEntries(Object.entries(localCopies).map(([file, sourcePath]) => [file, { kind: "local" as const, sourcePath }])),
    ),
    completeClient: (args: ChatLaunchCompleteClientArgs) => chatLaunch.completeClient(args, noPin),
    dispose: host.dispose,
  };
}
