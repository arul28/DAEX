import http from "node:http";
import { pipeline } from "node:stream/promises";
import { BRAND } from "../../../shared/brand";
import { AdeExpectedError } from "../../../shared/expectedError";
import { isRecord } from "../../../shared/guards";
import { signInCallbackOf, signInFinishesHere, signInReturnOf, type SignInCallback } from "../../../shared/signInReach";
import type { Logger } from "../logging/logger";
import { isAddressInUseError, listenOnLoopbackPort } from "../shared/loopbackPort";
import { SIGN_IN_RETURN_HEADERS, signInReturnPage } from "../shared/signInReturnPage";

/**
 * A provider's browser sign-in for a project on another computer.
 *
 * The provider sends the browser back to a localhost address, but the program
 * that waits there runs on the project's computer. So this computer listens on
 * that address for as long as the sign-in is open, and passes the one callback
 * through the machine's port forward. The machine keeps the PKCE verifier and
 * the token: only the callback itself crosses, never the browser's cookies.
 *
 * - The address comes from the sign-in link in the machine's own answer. No
 *   window names a host, a port or a path.
 * - A request counts only when it names this address (so not a site that points
 *   its own name at this computer) and brings the link's `state`.
 * - One callback, then the port is free. It is free too after a cancel, a
 *   failure, a disconnect and `SIGN_IN_TTL_MS`.
 *
 * `remoteSignIns.ts` lists the runtime actions that go through it.
 */

/** How long a sign-in waits for the browser. The providers' own waits are not longer. */
const SIGN_IN_TTL_MS = 10 * 60 * 1000;
/** How long a sign-in that ended waits for the browser to get its last page. */
const DRAIN_MS = 5_000;
/** How long the next step waits for the machine to hear a cancel. */
const CANCEL_WAIT_MS = 3_000;
/** How long the machine's sign-in gets to answer the check made before the browser opens. */
const REACH_TIMEOUT_MS = 15_000;
/** No sign-in uses this path: asking for it changes nothing on the machine. */
const REACH_PATH = "/daex-sign-in-check";
/** Where OpenCode's page posts an answer that came in the address's `#` part. */
const FRAGMENT_ANSWER_PATH = "/auth/token";
const MAX_FRAGMENT_ANSWER_BYTES = 64 * 1024;

export type SignInMachine = { targetId: string; name: string };

export type BridgedSignIn<Answer> = {
  machine: SignInMachine;
  /** Sign-ins of one family take the same callback ports. */
  family: string;
  /** The service in a sentence, when its name is known. */
  service: string | null;
  /** Starts the sign-in on its machine. */
  start(): Promise<Answer>;
  /** The page the browser opens, out of the machine's answer. */
  linkOf(answer: Answer): string | null;
  /** What `end` names it by. */
  idOf(answer: Answer): string;
  cancel(answer: Answer): Promise<unknown>;
};

type OpenSignIn = {
  id: string;
  family: string;
  machine: SignInMachine;
  callback: SignInCallback;
  servers: http.Server[];
  cancel: () => Promise<unknown>;
  /** The callback is on its way to the machine. */
  isPassing: boolean;
  /** Aborts what is on its way when the sign-in is cancelled. */
  stopped: AbortController;
  timer: ReturnType<typeof setTimeout> | null;
  closed: Promise<void> | null;
};

const urlHost = (callback: SignInCallback): string =>
  `${callback.host === "::1" ? "[::1]" : callback.host}:${callback.port}`;

export function createSignInCallbackBridge(deps: {
  /** The local end of a forward to the machine's loopback port; made again when its link came back. */
  ensureForward(targetId: string, port: number): Promise<{ localHost: string; localPort: number }>;
  releaseForward(targetId: string, port: number): Promise<void>;
  logger?: Pick<Logger, "warn"> | null;
  /** Test seam. */
  ttlMs?: number;
}) {
  const open = new Set<OpenSignIn>();
  /** The last start for each machine and family: the machine runs one of them at a time. */
  const starts = new Map<string, Promise<unknown>>();
  /** The last sign-in that took a port here, so two never race for one. */
  let portTurn: Promise<unknown> = Promise.resolve();

  // Never logs a request's address or body: they carry the authorization code.
  const warn = (event: string, machine: SignInMachine, error: unknown): void => {
    deps.logger?.warn(`sign_in_bridge.${event}`, {
      targetId: machine.targetId,
      error: error instanceof Error ? error.message : String(error),
    });
  };

  const cancelOnMachine = async (machine: SignInMachine, cancel: () => Promise<unknown>): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = new Promise<void>((resolve) => { timer = setTimeout(resolve, CANCEL_WAIT_MS); });
    const told = cancel().catch((error: unknown) => warn("cancel_failed", machine, error));
    await Promise.race([told, waited]);
    clearTimeout(timer);
  };

  const close = (signIn: OpenSignIn, options: { cancel?: boolean; force?: boolean } = {}): Promise<void> => {
    if (!signIn.closed) {
      if (signIn.timer) clearTimeout(signIn.timer);
      const force = setTimeout(() => signIn.servers.forEach((server) => server.closeAllConnections()), DRAIN_MS);
      force.unref?.();
      const drained = signIn.servers.map((server) => new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeIdleConnections();
      }));
      const told = options.cancel ? cancelOnMachine(signIn.machine, signIn.cancel) : undefined;
      signIn.closed = Promise.all([...drained, told]).then(async () => {
        clearTimeout(force);
        await deps.releaseForward(signIn.machine.targetId, signIn.callback.port)
          .catch((error: unknown) => warn("release_failed", signIn.machine, error));
        open.delete(signIn);
      });
    }
    if (options.force) {
      signIn.stopped.abort();
      for (const server of signIn.servers) server.closeAllConnections();
    }
    return signIn.closed;
  };

  const closeWhere = async (which: (signIn: OpenSignIn) => boolean): Promise<void> => {
    await Promise.all([...open].filter(which).map((signIn) => close(signIn, { cancel: true, force: true })));
  };

  /** One request to the sign-in on its machine. Rejects when nothing there answers it. */
  const askMachine = async (
    signIn: OpenSignIn,
    ask: { method: "GET" | "POST"; address: string; json?: Buffer },
    signal: AbortSignal,
  ): Promise<http.IncomingMessage> => {
    const forward = await deps.ensureForward(signIn.machine.targetId, signIn.callback.port);
    signal.throwIfAborted();
    const answer = await new Promise<http.IncomingMessage>((resolve, reject) => {
      http.request({
        host: forward.localHost,
        port: forward.localPort,
        method: ask.method,
        path: ask.address,
        headers: {
          host: urlHost(signIn.callback),
          ...(ask.json ? { "content-type": "application/json", "content-length": ask.json.byteLength } : {}),
        },
        agent: false,
        signal,
      }, resolve).on("error", reject).end(ask.json);
    });
    // The forward's own "nothing is listening there" page; no sign-in answers 502.
    if (answer.statusCode === 502) {
      answer.resume();
      throw new Error("Nothing listens for the sign-in there.");
    }
    return answer;
  };

  const sendPage = (response: http.ServerResponse, status: number, title: string, detail: string): void => {
    if (response.headersSent || response.destroyed) return;
    response.writeHead(status, { ...SIGN_IN_RETURN_HEADERS, connection: "close" }).end(signInReturnPage({ title, detail }));
  };

  /**
   * The machine's page, as one that can do nothing else here: another
   * program's page runs on this computer's localhost, where other local
   * servers keep their cookies.
   */
  const passAnswer = async (
    answer: http.IncomingMessage,
    response: http.ServerResponse,
    options: { postsAnswer?: boolean } = {},
  ): Promise<void> => {
    if (response.destroyed) {
      answer.resume();
      return;
    }
    const type = /^(?:text\/html|text\/plain|application\/json)\b/iu.exec(answer.headers["content-type"] ?? "")?.[0] ?? "text/plain";
    response.writeHead(answer.statusCode ?? 500, {
      ...SIGN_IN_RETURN_HEADERS,
      "content-type": `${type.toLowerCase()}; charset=utf-8`,
      ...(options.postsAnswer
        ? {
            "content-security-policy": `${SIGN_IN_RETURN_HEADERS["content-security-policy"]}; script-src 'unsafe-inline'; connect-src 'self'`,
            // `no-referrer` can turn the origin of the page's own post into `null`.
            "referrer-policy": "same-origin",
          }
        : {}),
      connection: "close",
    });
    await pipeline(answer, response);
  };

  /** Answers a request that comes too late: the callback is on its way, or the sign-in ended while a connection was still open. */
  const isSpent = (signIn: OpenSignIn, response: http.ServerResponse): boolean => {
    if (signIn.isPassing) {
      sendPage(response, 409, "This sign-in is already being completed", `Go back to ${BRAND.NAME} to continue.`);
    } else if (signIn.closed) {
      sendPage(response, 410, "This sign-in is no longer active", `Go back to ${BRAND.NAME} and start the sign-in again.`);
    }
    return signIn.isPassing || signIn.closed !== null;
  };

  /** Passes the sign-in's one answer on, and ends the sign-in with it. */
  const passCallback = async (
    signIn: OpenSignIn,
    ask: Parameters<typeof askMachine>[1],
    response: http.ServerResponse,
  ): Promise<void> => {
    if (isSpent(signIn, response)) return;
    signIn.isPassing = true;
    let isAnswered = false;
    try {
      // Goes on when the person closes the tab: the machine has the code by then.
      const answer = await askMachine(signIn, ask, signIn.stopped.signal);
      isAnswered = true;
      void close(signIn);
      await passAnswer(answer, response);
    } catch (error) {
      if (isAnswered) {
        response.destroy();
        return;
      }
      signIn.isPassing = false;
      if (signIn.stopped.signal.aborted) return;
      warn("callback_failed", signIn.machine, error);
      sendPage(
        response,
        502,
        `${BRAND.NAME} could not reach ${signIn.machine.name}`,
        `Check that ${signIn.machine.name} is on and connected, then reload this page. If that does not help, start the sign-in again in ${BRAND.NAME}.`,
      );
    }
  };

  const notFound = (response: http.ServerResponse): void => {
    response.writeHead(404, { "content-type": "text/plain; charset=utf-8", connection: "close" }).end("Not found.");
  };

  /** The JSON that the page at a fragment callback posts, when it belongs to this sign-in. */
  const readFragmentAnswer = async (signIn: OpenSignIn, request: http.IncomingMessage): Promise<Buffer | null> => {
    // The page's own script sends its origin; every other site sends another one.
    if (request.headers.origin !== `http://${urlHost(signIn.callback)}`) return null;
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of request as AsyncIterable<Buffer>) {
      bytes += chunk.byteLength;
      if (bytes > MAX_FRAGMENT_ANSWER_BYTES) return null;
      chunks.push(chunk);
    }
    const json = Buffer.concat(chunks);
    const answer: unknown = JSON.parse(json.toString("utf8"));
    if (!isRecord(answer)) return null;
    // A refusal comes without the state.
    const isRefusal = Boolean(answer.error) && !answer.access_token;
    return isRefusal || answer.state === signIn.callback.state ? json : null;
  };

  const takeRequest = async (
    signIn: OpenSignIn,
    request: http.IncomingMessage,
    response: http.ServerResponse,
  ): Promise<void> => {
    const { callback } = signIn;
    const address = request.url ?? "";
    const [path, query] = address.split(/\?(.*)/su, 2);
    if (request.headers.host !== urlHost(callback)) return notFound(response);

    if (callback.inFragment) {
      if (request.method === "POST" && path === FRAGMENT_ANSWER_PATH) {
        const json = await readFragmentAnswer(signIn, request).catch(() => null);
        if (!json) return notFound(response);
        return await passCallback(signIn, { method: "POST", address: path, json }, response);
      }
      if (request.method !== "GET" || path !== callback.path) return notFound(response);
      if (isSpent(signIn, response)) return;
      // Only the page that reads the answer: the machine still waits.
      try {
        const page = await askMachine(signIn, { method: "GET", address }, signIn.stopped.signal);
        await passAnswer(page, response, { postsAnswer: true });
      } catch (error) {
        warn("page_failed", signIn.machine, error);
        sendPage(response, 502, `${BRAND.NAME} could not reach ${signIn.machine.name}`, "Reload this page to try again.");
      }
      return;
    }

    if (request.method !== "GET" || path !== callback.path) return notFound(response);
    const states = new URLSearchParams(query ?? "").getAll("state");
    if (states.length !== 1 || states[0] !== callback.state) {
      // Never passed on: several providers end their sign-in at a wrong state.
      sendPage(response, 400, "This sign-in is no longer active", `Go back to ${BRAND.NAME} and start the sign-in again.`);
      return;
    }
    await passCallback(signIn, { method: "GET", address }, response);
  };

  /** Takes the callback address here. A browser may read `localhost` as either loopback, so both must be this app's. */
  const listenHere = async (signIn: OpenSignIn): Promise<void> => {
    const { host, port } = signIn.callback;
    for (const address of host === "localhost" ? ["127.0.0.1", "::1"] as const : [host]) {
      const server = http.createServer((request, response) => {
        void takeRequest(signIn, request, response).catch((error: unknown) => {
          warn("request_failed", signIn.machine, error);
          response.destroy();
        });
      });
      try {
        await listenOnLoopbackPort(server, address, port, () => signIn.closed !== null);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code;
        // A computer with IPv6 off reads `localhost` as 127.0.0.1 only.
        if (host === "localhost" && address === "::1" && (code === "EADDRNOTAVAIL" || code === "EAFNOSUPPORT")) continue;
        throw error;
      }
      if (signIn.closed) {
        server.close();
        return;
      }
      signIn.servers.push(server);
    }
  };

  const startOnce = async <Answer>(signIn: BridgedSignIn<Answer>): Promise<Answer> => {
    const { machine } = signIn;
    const subject = signIn.service ? `The ${signIn.service} sign-in` : "This sign-in";
    const portInUse = (port: string | number, where: string, there: boolean, cause: unknown): Error => new AdeExpectedError(
      `${subject} cannot start because port ${port} is already in use on ${where}. `
        + `Stop the sign-in or the app that uses it${there ? " there" : ""}, then try again.`,
      "user",
      { cause },
    );

    // Its machine ends the earlier one by itself, but only of the same project.
    await closeWhere((other) => other.family === signIn.family && other.machine.targetId === machine.targetId);
    const answer = await signIn.start().catch((error: unknown) => {
      // The machine's own refusal names only a port, which reads as this computer.
      const used = /\bport (\d+(?: or \d+)?)\b.*\bin use\b/isu.exec(error instanceof Error ? error.message : "");
      throw used ? portInUse(used[1]!, machine.name, true, error) : error;
    });
    const link = signIn.linkOf(answer);
    const callback = link ? signInCallbackOf(link) : null;
    const cancel = () => signIn.cancel(answer);
    if (!callback) {
      if (!link || signInFinishesHere(signInReturnOf(link), { isWeb: false, remote: true })) return answer;
      await cancelOnMachine(machine, cancel);
      throw new AdeExpectedError(
        `${subject} opens a page that only ${machine.name} can show. Sign in on ${machine.name}, or use another method.`,
        "user",
      );
    }

    const opened: OpenSignIn = {
      id: signIn.idOf(answer),
      family: signIn.family,
      machine,
      callback,
      servers: [],
      cancel,
      isPassing: false,
      stopped: new AbortController(),
      timer: null,
      closed: null,
    };
    const turn = portTurn.then(async () => {
      await closeWhere((other) => other.callback.port === callback.port);
      open.add(opened);
      await listenHere(opened);
    });
    portTurn = turn.catch(() => undefined);
    try {
      await turn.catch((error: unknown) => {
        if (isAddressInUseError(error)) throw portInUse(callback.port, "this computer", false, error);
        // Windows keeps some port ranges for itself.
        if ((error as NodeJS.ErrnoException | null)?.code === "EACCES") {
          throw new AdeExpectedError(
            `${subject} cannot start because this computer does not allow port ${callback.port}. Start it again, or use another method.`,
            "environment",
            { cause: error },
          );
        }
        throw error;
      });
      // Before the browser opens: a machine that passes no ports on must fail
      // here, not after the person approved.
      const reach = AbortSignal.any([opened.stopped.signal, AbortSignal.timeout(REACH_TIMEOUT_MS)]);
      await askMachine(opened, { method: "GET", address: REACH_PATH }, reach).then((reached) => reached.resume(), (error: unknown) => {
        if (opened.closed) return;
        warn("unreachable", machine, error);
        throw new AdeExpectedError(
          `This computer cannot reach the ${signIn.service ? `${signIn.service} ` : ""}sign-in on ${machine.name}. `
            + `Check that ${machine.name} is connected and that ${BRAND.NAME} is up to date there, then try again.`,
          "environment",
          { cause: error },
        );
      });
      // Its machine was disconnected, or another sign-in took the port.
      if (opened.closed) throw new AdeExpectedError(`${subject} was cancelled.`, "user");
      opened.timer = setTimeout(() => void close(opened, { cancel: true, force: true }), deps.ttlMs ?? SIGN_IN_TTL_MS);
      opened.timer.unref?.();
      return answer;
    } catch (error) {
      await close(opened, { cancel: true, force: true });
      throw error;
    }
  };

  return {
    /** Starts a sign-in on its machine, and answers once a callback here can reach it. */
    start<Answer>(signIn: BridgedSignIn<Answer>): Promise<Answer> {
      const lane = `${signIn.machine.targetId}\0${signIn.family}`;
      const work = (starts.get(lane) ?? Promise.resolve()).then(() => startOnce(signIn));
      const settled = work.then(() => undefined, () => undefined);
      starts.set(lane, settled);
      void settled.then(() => {
        if (starts.get(lane) === settled) starts.delete(lane);
      });
      return work;
    },
    /** The sign-in ended on its machine. An id that is not open changes nothing. */
    async end(id: string): Promise<void> {
      await Promise.all([...open].filter((signIn) => signIn.id === id).map((signIn) => close(signIn)));
    },
    /** Cancels every open sign-in that `which` names. */
    cancelWhere(which: (signIn: { targetId: string; family: string }) => boolean): Promise<void> {
      return closeWhere((signIn) => which({ targetId: signIn.machine.targetId, family: signIn.family }));
    },
  };
}
