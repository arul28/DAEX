/**
 * One OpenCode sign-in at a time, from the way the person picks to its end.
 *
 * The sign-in runs in OpenCode on the page's computer: the start, the cancel
 * and the status feed all name that computer (`pin`). Cancel, the sheet going
 * away and a link we refuse each stop it there. An approval that lands while
 * a cancel is on its way still counts, so the caller hears about it.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BRAND } from "../../../../../shared/brand";
import { isAllowedOpenCodeOAuthUrl, openCodeOAuthUrlReturnsToLocalhost } from "../../../../../shared/opencodeOAuth";
import type {
  OpenCodeOAuthStatusEvent,
  OpenCodeProviderAuthMethod,
  OpenCodeProviderAuthPrompt,
} from "../../../../../shared/types/config";
import { useCopyToClipboard } from "../../../../hooks/useCopyToClipboard";
import { openExternalUrl, openUrlInAdeBrowser } from "../../../../lib/openExternal";
import { plainErrorText } from "../../../../lib/plainError";
import { useSettingsMachineScope } from "../../SettingsMachineScope";
import { useActiveSignInLock } from "../signInTransport";
import { promptDefaults, promptsMissing, visiblePrompts } from "./OpenCodePromptFields";
import { useOpenCodeHostSignIn } from "./openCodeHostSignIn";

type OpenCodeSignInTarget = {
  providerId: string;
  providerName: string;
  /** The provider's full method list; a method's index is OpenCode's. */
  methods: OpenCodeProviderAuthMethod[];
};

/** `idle`: nothing picked yet, or the sign-in was cancelled. */
type OpenCodeSignInStage = "idle" | "form" | "starting" | "waiting" | "done" | "failed";

type OpenCodeSignInFailure = { title: string; detail: string | null; stopped?: boolean };

/** Where the sign-in page opens by itself. `copy`: nowhere; the link is copied. */
type OpenCodeSignInBrowser = "system" | "ade-browser" | "copy";

const BROWSER_STORAGE_KEY = "ade.opencode.oauthOpenTarget";
const CODE_PATTERN = /[A-Z0-9]{4,}-[A-Z0-9]{4,}/;

function readBrowser(): OpenCodeSignInBrowser {
  try {
    const stored = localStorage.getItem(BROWSER_STORAGE_KEY);
    // `view` was "show me the link, open nothing".
    if (stored === "copy" || stored === "view") return "copy";
    if (stored === "ade-browser") return stored;
  } catch {
    // Storage can be off; the system browser is the default.
  }
  return "system";
}

function rememberBrowser(browser: OpenCodeSignInBrowser): void {
  try {
    localStorage.setItem(BROWSER_STORAGE_KEY, browser);
  } catch {
    // Not remembered; this sign-in still opens where the person asked.
  }
}

function openIn(browser: Exclude<OpenCodeSignInBrowser, "copy">, url: string): void {
  if (browser === "ade-browser") openUrlInAdeBrowser(url);
  else openExternalUrl(url);
}

type Run = OpenCodeSignInTarget & { methodIndex: number };
type StartedPage = { url: string | null; code: string | null; instructions: string | null };

const NO_PROMPTS: OpenCodeProviderAuthPrompt[] = [];

export type OpenCodeSignIn = {
  stage: OpenCodeSignInStage;
  /** What the running, or last, sign-in is for. It does not follow a refresh of the page. */
  target: OpenCodeSignInTarget;
  prompts: OpenCodeProviderAuthPrompt[];
  answers: Record<string, string>;
  answer: (key: string, value: string) => void;
  canContinue: boolean;
  page: StartedPage | null;
  browser: OpenCodeSignInBrowser;
  failure: OpenCodeSignInFailure | null;
  /** Start with this method, or ask its questions first. */
  pick: (methodIndex: number) => void;
  /** Start with the answers given. */
  submit: () => void;
  /** Open the sign-in page again, in the browser last used. */
  openPage: (url: string) => void;
  /** Open it in the other browser, and use that one from now on. */
  openPageIn: (browser: "system" | "ade-browser") => void;
  /** Back to the list. Stops a running sign-in on its computer. */
  leave: () => void;
  /** After a failure: the questions again, or the same start. */
  tryAgain: () => void;
};

export function useOpenCodeSignIn({
  target,
  onConnected,
  onBlocked,
}: {
  target: OpenCodeSignInTarget;
  /** The login is saved. Runs once per sign-in, also when the approval beat a cancel. */
  onConnected: () => void;
  /** A session uses the provider now, so the computer refused the start. The list of accounts names it. */
  onBlocked?: () => void;
}): OpenCodeSignIn {
  const { pin } = useSettingsMachineScope();
  const pinKey = pin?.key ?? null;
  const [run, setRun] = useState<Run | null>(null);
  const [stage, setStageState] = useState<OpenCodeSignInStage>("idle");
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [page, setPage] = useState<StartedPage | null>(null);
  const [failure, setFailure] = useState<OpenCodeSignInFailure | null>(null);
  const [browser, setBrowser] = useState<OpenCodeSignInBrowser>(readBrowser);
  const { copy } = useCopyToClipboard();

  // A refresh that changes the page's provider must not retarget a sign-in
  // that runs: it would lose its own "connected" event.
  const shown: OpenCodeSignInTarget = run ?? target;
  const { localhostWorks } = useOpenCodeHostSignIn(shown.providerId);
  const prompts = run?.methods[run.methodIndex]?.prompts ?? NO_PROMPTS;
  useActiveSignInLock(stage === "starting" || stage === "waiting");

  // Read through refs, so the feed below re-subscribes only for another
  // computer or provider: a pinned feed that restarts mid-flow can miss the end.
  const latest = useRef({ pin, onConnected, onBlocked, stage });
  latest.current = { pin, onConnected, onBlocked, stage: latest.current.stage };
  const setStage = useCallback((next: OpenCodeSignInStage) => {
    latest.current.stage = next;
    setStageState(next);
  }, []);

  /** Names the attempt on screen; an answer for another one is late. */
  const attemptRef = useRef(0);
  /** The provider whose sign-in may run on the computer. */
  const activeRef = useRef<string | null>(null);
  /** The last start or cancel, so the next start does not overtake it. */
  const callsRef = useRef<Promise<unknown>>(Promise.resolve());

  const cancelOnMachine = useCallback((providerId: string) => {
    const call = window.ade.ai.opencodeOAuthCancel({ providerId }, latest.current.pin).catch(() => undefined);
    callsRef.current = Promise.all([callsRef.current, call]);
    return call;
  }, []);

  // The sheet can go away with the page, not only by its buttons.
  useEffect(() => () => {
    attemptRef.current += 1;
    if (activeRef.current) {
      void window.ade.ai.opencodeOAuthCancel({ providerId: activeRef.current }, latest.current.pin).catch(() => undefined);
    }
  }, []);

  const watchedId = shown.providerId;
  useEffect(() => window.ade.ai.onOpencodeOAuthStatus((event: OpenCodeOAuthStatusEvent) => {
    if (event.providerId !== watchedId || event.state === "pending") return;
    activeRef.current = null;
    if (event.state === "connected") {
      if (latest.current.stage === "done") return;
      // Signed in: a start that is still on its way is not needed any more.
      attemptRef.current += 1;
      // Idle after a cancel the approval was faster than: the list shows it.
      if (latest.current.stage !== "idle") setStage("done");
      latest.current.onConnected();
      return;
    }
    // Before the page opens, the start call itself reports what went wrong.
    if (latest.current.stage !== "waiting") return;
    setFailure(
      event.state === "cancelled"
        ? { title: "The sign-in was stopped.", detail: event.error ?? null, stopped: true }
        : event.state === "timeout"
          ? { title: "The sign-in ran out of time.", detail: event.error ?? "Nobody approved it on the page. Start it again when you are ready." }
          : { title: "Sign-in did not complete.", detail: event.error ?? null },
    );
    setStage("failed");
  }, latest.current.pin), [pinKey, setStage, watchedId]);

  const start = useCallback((next: Run, given: Record<string, string>) => {
    const attempt = ++attemptRef.current;
    const late = () => attemptRef.current !== attempt;
    const fail = (value: OpenCodeSignInFailure) => {
      setFailure(value);
      setStage("failed");
    };
    setFailure(null);
    setPage(null);
    setStage("starting");
    const before = callsRef.current;
    callsRef.current = (async () => {
      await before;
      if (late()) return;
      activeRef.current = next.providerId;
      const asked = visiblePrompts(next.methods[next.methodIndex]?.prompts ?? NO_PROMPTS, given);
      try {
        const started = await window.ade.ai.opencodeOAuthStart({
          providerId: next.providerId,
          methodIndex: next.methodIndex,
          inputs: asked.length
            ? Object.fromEntries(asked.map((prompt) => [prompt.key, given[prompt.key]?.trim() ?? ""]))
            : undefined,
        }, latest.current.pin);
        // Refused before anything ran: there is no attempt to cancel.
        if (started.error || started.blockers?.length) {
          if (late()) return;
          activeRef.current = null;
          if (started.blockers?.length && latest.current.onBlocked) {
            setStage("idle");
            latest.current.onBlocked();
          } else {
            fail({ title: "The sign-in could not start.", detail: started.error ?? null });
          }
          return;
        }
        const url = started.url || null;
        const refusal = late() || !url
          ? null
          : !isAllowedOpenCodeOAuthUrl(url)
            ? "OpenCode returned an unsafe sign-in link."
            : !localhostWorks && openCodeOAuthUrlReturnsToLocalhost(url)
              ? `A web page can't finish this sign-in. Use another way, or sign in from the ${BRAND.NAME} desktop app.`
              : null;
        if (late() || refusal) {
          await window.ade.ai.opencodeOAuthCancel({ providerId: next.providerId }, latest.current.pin).catch(() => undefined);
          if (late()) return;
          activeRef.current = null;
          if (refusal) fail({ title: "The sign-in could not start.", detail: refusal });
          return;
        }
        setPage({
          url,
          code: started.instructions?.match(CODE_PATTERN)?.[0] ?? null,
          instructions: started.instructions?.trim() || null,
        });
        setStage("waiting");
        if (!url) return;
        const where = readBrowser();
        if (where === "copy") void copy(url);
        else openIn(where, url);
      } catch (err) {
        if (late()) return;
        activeRef.current = null;
        fail({ title: "The sign-in could not start.", detail: plainErrorText(err, `${BRAND.NAME} couldn't start that sign-in.`) });
      }
    })();
  }, [copy, localhostWorks, setStage]);

  const pick = useCallback((methodIndex: number) => {
    const next: Run = { ...target, methodIndex };
    const asks = target.methods[methodIndex]?.prompts ?? NO_PROMPTS;
    const defaults = promptDefaults(asks);
    setRun(next);
    setAnswers(defaults);
    if (asks.length > 0) {
      setFailure(null);
      setPage(null);
      setStage("form");
    } else {
      start(next, defaults);
    }
  }, [setStage, start, target]);

  const canContinue = run !== null && !promptsMissing(prompts, answers);
  const submit = useCallback(() => {
    if (run && canContinue) start(run, answers);
  }, [answers, canContinue, run, start]);

  const leave = useCallback(() => {
    const running = latest.current.stage === "starting" || latest.current.stage === "waiting";
    attemptRef.current += 1;
    setStage("idle");
    // A start still on its way is stopped when it answers; stop it now too.
    if (running && activeRef.current) void cancelOnMachine(activeRef.current);
  }, [cancelOnMachine, setStage]);

  const tryAgain = useCallback(() => {
    if (!run) return;
    if (prompts.length > 0) setStage("form");
    else start(run, answers);
  }, [answers, prompts, run, setStage, start]);

  // Someone who only copies links still gets a page from the button that opens it.
  const openPage = useCallback((url: string) => openIn(browser === "copy" ? "system" : browser, url), [browser]);
  const openPageIn = useCallback((next: "system" | "ade-browser") => {
    setBrowser(next);
    rememberBrowser(next);
    if (page?.url) openIn(next, page.url);
  }, [page]);

  const answer = useCallback((key: string, value: string) => setAnswers((prev) => ({ ...prev, [key]: value })), []);

  return useMemo(() => ({
    stage, target: shown, prompts, answers, answer, canContinue, page, browser, failure, pick, submit, openPage, openPageIn, leave, tryAgain,
  }), [answer, answers, browser, canContinue, failure, leave, openPage, openPageIn, page, pick, prompts, shown, stage, submit, tryAgain]);
}
