import React, { useEffect, useMemo, useState } from "react";
import { useNoticeCornerHeld } from "./toast/cornerNoticeDock";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { CaretRight, Check } from "@phosphor-icons/react";
import { useNavigate } from "react-router-dom";
import type { ChatLaunchSnapshot } from "../../../shared/types";
import { chatLaunchMilestones, chatLaunchStartedAt, chatLaunchStatusLine, isChatLaunchSucceeded } from "../../../shared/chatLaunch";
import { isCloudCliSignInLaunch } from "../../../shared/cloudLaunchCard";
import {
  chatLaunchStore,
  dismissChatLaunches,
  getChatLaunchOriginClientId,
  useChatLaunchSelector,
} from "../../state/chatLaunchStore";
import { selectSlideOutLaunches, useChatLaunchSlideOutVisible } from "./chatLaunchSlideOutVisibility";
export { selectSlideOutLaunches, useChatLaunchSlideOutVisible };
import { cloudAccountNow } from "../../state/cloudAccountStore";
import { upstreamChatRouteOf } from "../../../shared/upstreamRoutes";
import { STANDARD_EASE } from "../../lib/motion";
import { cn } from "../ui/cn";
import { cancelChatLaunch } from "../chat/launch/chatLaunchActions";
import { LaneSetupCard } from "../chat/launch/LaneSetupCard";
import { LaunchAgentMark, launchProviderId } from "../chat/launch/LaneSetupHeader";
import { CloudCliLaunchCard } from "../chat/launch/CloudCliLaunchCard";
import { LaunchStageGlyph, StepCardCloudMark, StepCardHeader, StepCardWarningBadge } from "../chat/launch/stepCardParts";
import { LaunchProgressRail, launchRailStages } from "../chat/launch/LaunchProgressRail";
import { useLaunchDurationText } from "../chat/launch/launchClock";
import { LaneIcon } from "../ui/vcsIcons";
import { CloudLogo } from "../remoteTargets/cloudBrand";
import { NoticeCloseButton } from "../ui/notice/NoticeParts";
import { ToastCard } from "../ui/notice/ToastCard";
import { noticeTone, type NoticeTone } from "../ui/notice/noticeTones";

/** A launch's tone on the shared notice palette: failed is red, like every other failure. */
function launchTone(failed: boolean, succeeded: boolean): NoticeTone {
  if (failed) return "error";
  if (succeeded) return "success";
  return "accent";
}

/**
 * The Launches slide-out: this window's new-lane launches whose setup the
 * person is not looking at. A chat pane on screen that shows a launch's setup
 * marks it watched (`watchChatLaunch`); every other launch of this window is
 * listed, local, paired-machine and DAEX Cloud alike, from its first step to
 * its last, whatever its mode (a cloud computer starts every launch in the
 * background). So a foreground chat shows here while another chat or tab is
 * in front, and leaves when its own chat is.
 *
 * It wears the setup card's night sky (`stepCard.css`), so the two read as
 * one thing. Calm by default: one line per launch with a segmented rail, expanding to its
 * few steps and its actions on click. A launch that waits for a sign-in shows
 * one button, which opens the chat: the sign-in step never opens in here. It leaves on its own a few
 * seconds after everything it shows has started; a failed launch stays until
 * it is handled or dismissed.
 */

export const CHAT_LAUNCH_SLIDE_OUT_AUTO_DISMISS_MS = 3_000;

function useSlideOutLaunches(): ChatLaunchSnapshot[] {
  return useChatLaunchSelector(
    (state) => selectSlideOutLaunches(state.entries, state.dismissed, state.watched, getChatLaunchOriginClientId()),
    (a, b) => a.length === b.length && a.every((launch, index) => launch === b[index]),
  );
}

/**
 * A CLI launch still on the fetch stage has no lane and no session. Closing
 * the slide-out is the only control in view, so it cancels that launch.
 * Anything past fetch or already assigned a Cloud computer has resources
 * to delete. Leave that to the row's Cancel button, which asks first.
 */
export function cliFetchDismissCancels(launch: ChatLaunchSnapshot): boolean {
  if (launch.cloud?.instanceId) return false;
  if (launch.kind !== "cli" || launch.phase !== "running" || launch.laneCreated || launch.sessionId) return false;
  const active = launch.stages.find((stage) => stage.status === "running")
    ?? launch.stages.find((stage) => stage.status === "pending");
  return !active || active.id === "fetch";
}

function slideOutHeadline(launches: ChatLaunchSnapshot[]): string {
  const running = launches.filter((launch) => !isChatLaunchSucceeded(launch) && launch.phase !== "failed").length;
  if (running > 0) return running === 1 ? "Setting up your lane…" : `Setting up ${running} lanes…`;
  const ready = launches.filter(isChatLaunchSucceeded).length;
  const failed = launches.filter((launch) => launch.phase === "failed").length;
  return [ready ? `${ready} ready` : null, failed ? `${failed} failed` : null].filter(Boolean).join(" · ") || "Launches";
}

function LaunchElapsed({ launch, className }: { launch: ChatLaunchSnapshot; className?: string }) {
  const live = !launch.endedAt && launch.phase !== "failed" && !isChatLaunchSucceeded(launch);
  const text = useLaunchDurationText(chatLaunchStartedAt(launch), launch.endedAt, live);
  return <span className={className ?? "shrink-0 tabular-nums text-fg/50"}>{text}</span>;
}

/**
 * One launch. Memoized on the snapshot object: the store keeps every other
 * launch's snapshot identity when one launch moves, so a checkout tick
 * re-renders only the row it belongs to.
 */
const LaunchRow = React.memo(function LaunchRow({ launch, alone }: { launch: ChatLaunchSnapshot; alone: boolean }) {
  const navigate = useNavigate();
  const reduceMotion = useReducedMotion();
  const cliSetup = isCloudCliSignInLaunch(launch);
  const failed = launch.phase === "failed";
  const signIn = !failed ? launch.cloud?.signIn ?? null : null;
  // Each new actionable state (failure, a new sign-in prompt, CLI setup) opens the row even if an earlier prompt was collapsed.
  const attentionKey = failed
    ? `failed:${launch.endedAt ?? ""}`
    : signIn != null
      ? `signIn:${signIn.provider}:${signIn.jobId ?? ""}:${signIn.url ?? ""}:${signIn.userCode ?? ""}`
      : cliSetup
        ? "cli"
        : null;
  const [expanded, setExpanded] = useState(attentionKey != null);
  const succeeded = isChatLaunchSucceeded(launch);
  useEffect(() => {
    if (attentionKey != null) setExpanded(true);
  }, [attentionKey]);
  const railStages = useMemo(() => launchRailStages(chatLaunchMilestones(launch)), [launch]);
  // A chat that waits for a sign-in opens before its session exists: its pane has the sign-in step.
  const canOpen = Boolean(launch.sessionId) && (launch.kind !== "chat" || launch.sessionCreated || signIn != null);
  const open = canOpen
    ? () => {
        const params = new URLSearchParams({ laneId: launch.laneId, sessionId: launch.sessionId ?? "" });
        navigate(upstreamChatRouteOf(cloudAccountNow()?.upstream, launch) ?? `/work?${params.toString()}`);
      }
    : null;
  const tone = launchTone(failed, succeeded);
  const cloud = launch.cloud != null;
  const cloudRunning = cloud && !failed && !succeeded;
  const statusLine = chatLaunchStatusLine(launch);
  // An ADE Cloud clone's percent in the blue, as on the step card.
  const statusPercent = cloudRunning ? /^(.*) · (\d{1,3}%)$/.exec(statusLine) : null;
  return (
    <li
      data-testid="chat-launch-row"
      data-launch-id={launch.launchId}
      className={cn("ade-lsc-launch transition-colors", !expanded && "hover:bg-fg/[0.03]")}
    >
      <button
        type="button"
        onClick={() => setExpanded((value) => !value)}
        aria-expanded={expanded}
        className="flex w-full min-w-0 items-start gap-3 text-left"
      >
        {/* The agent that will run, on the DAEX Cloud computer it runs on. */}
        <span className="ade-lsc-mark" aria-hidden>
          <LaunchAgentMark provider={launchProviderId(launch)} />
          <span className="ade-lsc-badge" data-cloud={cloudRunning ? "" : undefined}>
            {failed ? (
              <LaunchStageGlyph status="failed" size={11} />
            ) : succeeded ? (
              <Check size={10} weight="bold" style={{ color: noticeTone("success").color }} />
            ) : cloud ? (
              <CloudLogo size={11} />
            ) : (
              <LaunchStageGlyph status="running" size={12} />
            )}
          </span>
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="flex min-w-0 items-center gap-2">
            <span className="min-w-0 flex-1 truncate text-[13px] font-medium leading-snug text-fg" title={launch.title || launch.prompt.text}>
              {launch.title || launch.prompt.text}
            </span>
            {launch.kind === "chat" ? null : (
              <span className="shrink-0 rounded-full border border-fg/[0.09] bg-fg/[0.04] px-1.5 py-px text-[10px] text-muted-fg">
                {launch.kind === "cli" ? "CLI" : "Lane"}
              </span>
            )}
            <CaretRight
              size={10}
              weight="bold"
              aria-hidden
              className={cn("shrink-0 text-muted-fg transition-transform duration-150", expanded && "rotate-90")}
            />
          </span>
          <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[11.5px]">
            <span
              className="min-w-0 max-w-[62%] truncate leading-snug"
              title={statusLine}
              style={{ color: failed || succeeded ? noticeTone(tone).text : signIn ? "var(--adec-pill-fg)" : "var(--color-muted-fg)" }}
              data-testid="chat-launch-row-status"
            >
              {statusPercent ? (
                <>
                  {statusPercent[1]}
                  {" · "}
                  <span className="adec-percent tabular-nums">{statusPercent[2]}</span>
                </>
              ) : statusLine}
            </span>
            <span className="shrink-0 text-fg/25" aria-hidden>·</span>
            <span className="flex min-w-0 flex-1 items-center gap-1 text-muted-fg">
              <LaneIcon size={11} className="shrink-0" />
              <span className="min-w-0 truncate">{launch.laneName}</span>
            </span>
            {/* A launch on its own has its time in the header, as the setup card does. */}
            {alone ? null : <LaunchElapsed launch={launch} />}
          </span>
          <LaunchProgressRail stages={railStages} cloud={cloud} className="mt-2" />
        </span>
      </button>
      <AnimatePresence initial={false}>
        {expanded ? (
          <motion.div
            key="stages"
            initial={reduceMotion ? false : { opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: "auto" }}
            exit={reduceMotion ? undefined : { opacity: 0, height: 0 }}
            transition={{ duration: 0.18, ease: STANDARD_EASE }}
            className="overflow-hidden"
          >
            <div className="pt-3">
              {cliSetup ? (
                <CloudCliLaunchCard compact snapshot={launch} onDismiss={() => dismissChatLaunches([launch.launchId])} />
              ) : (
                <LaneSetupCard snapshot={launch} variant="compact" showTitle={false} onOpen={open} />
              )}
            </div>
          </motion.div>
        ) : null}
      </AnimatePresence>
    </li>
  );
});

export function ChatLaunchesSlideOut() {
  const launches = useSlideOutLaunches();
  const anyRunning = launches.some((launch) => launch.phase !== "failed" && !isChatLaunchSucceeded(launch));
  const succeededIds = useMemo(
    () => launches.filter(isChatLaunchSucceeded).map((launch) => launch.launchId),
    [launches],
  );
  const succeededKey = succeededIds.join("|");

  // Once nothing it shows is still setting up, successful rows leave after a
  // short beat; failures stay until handled.
  // Not while the notice corner is held: the row has not been seen yet.
  const cornerHeld = useNoticeCornerHeld();
  useEffect(() => {
    if (cornerHeld || anyRunning || succeededIds.length === 0) return undefined;
    const ids = [...succeededIds];
    const timer = window.setTimeout(() => dismissChatLaunches(ids, "automatic"), CHAT_LAUNCH_SLIDE_OUT_AUTO_DISMISS_MS);
    return () => window.clearTimeout(timer);
    // `succeededKey` stands in for the id list.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [anyRunning, cornerHeld, succeededKey]);

  if (launches.length === 0) return null;
  const hasFailure = launches.some((launch) => launch.phase === "failed");
  const close = () => {
    const notices: string[] = [];
    const dismissed: string[] = [];
    for (const launch of launches) {
      if (cliFetchDismissCancels(launch)) void cancelChatLaunch(launch.launchId).catch(() => undefined);
      // Closing a progress notice shouldn't remove a sign-in from Work,
      // even if the launch hasn't reached its provider step yet.
      if (launch.kind === "cli" && launch.cloud && !launch.sessionId) notices.push(launch.launchId);
      else dismissed.push(launch.launchId);
    }
    dismissChatLaunches(notices, "notice");
    dismissChatLaunches(dismissed);
  };
  const tone: NoticeTone = hasFailure && !anyRunning ? "error" : anyRunning ? "accent" : "success";
  const headline = slideOutHeadline(launches);
  // Rendered through the shared ToastCard primitive with the step card's night-sky header.
  return (
    <ToastCard
      testId="chat-launches-slide-out"
      className="ade-lsc ade-lsc-float"
      model={{
        tone,
        role: hasFailure ? "alert" : "status",
        title: headline,
        report: false,
        header: (
          <StepCardHeader
            small
            mark={launches.some((launch) => launch.cloud != null)
              ? <StepCardCloudMark size={20} failed={hasFailure} />
              : <><LaunchAgentMark provider={null} />{hasFailure ? <StepCardWarningBadge /> : null}</>}
            title={headline}
            titleTestId="chat-launches-headline"
            trailing={(
              <>
                {launches.length === 1 ? <LaunchElapsed launch={launches[0]!} className="ade-lsc-time" /> : null}
                <NoticeCloseButton onClick={close} label="Dismiss launches" />
              </>
            )}
          />
        ),
        content: (
          <ul data-testid="chat-launches-list" className="ade-lsc-list">
            {launches.map((launch) => (
              <LaunchRow key={launch.launchId} launch={launch} alone={launches.length === 1} />
            ))}
          </ul>
        ),
      }}
    />
  );
}

/** Test seam: what the slide-out would show right now. */
export function currentSlideOutLaunchesForTests(): ChatLaunchSnapshot[] {
  const state = chatLaunchStore.getState();
  return selectSlideOutLaunches(state.entries, state.dismissed, state.watched, getChatLaunchOriginClientId());
}
