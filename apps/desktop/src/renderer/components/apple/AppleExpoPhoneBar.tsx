import { useEffect, useRef, useState, type MutableRefObject } from "react";
import { cn } from "../ui/cn";
import { DeviceMobile } from "@phosphor-icons/react";
import type { OpenProjectBinding } from "../../../shared/types/core";
import { expoPreviewId, newestExpoServer, type AppleExpoSendToPhoneResult } from "../../../shared/types/iosSimulator";
import { BRAND } from "../../../shared/brand";
import { Button } from "../ui/Button";
import { captureError } from "../../../shared/sentry/capture";
import { useDeviceMachinePin } from "./useDeviceMachinePin";

const POLL_MS = 10_000;

type SendState =
  | { kind: "idle" }
  | { kind: "sending" }
  | { kind: "sent"; inChat: boolean }
  | { kind: "refused"; message: string; detail?: string | null };

/**
 * "Send to my iPhone" for the lane's running Expo preview.
 *
 * Shown only while a preview runs on the lane's machine (any OS: Metro runs on
 * Windows too, so this sits above the simulator body, not inside it). The send
 * puts the preview on the person's phone; the link itself is never shown here
 * and never reaches an agent — DAEX Mobile fetches it when the person taps.
 */
export function AppleExpoPhoneBar({
  laneId,
  chatSessionId = null,
  pinRef,
  pinKey,
  hidden,
}: {
  laneId: string | null;
  /** The chat whose tools pane holds this bar: the phone card goes there. */
  chatSessionId?: string | null;
  pinRef: MutableRefObject<OpenProjectBinding>;
  /** Changes when the lane's machine does: the running preview is re-read there. */
  pinKey: string;
  hidden: boolean;
}) {
  const [projectName, setProjectName] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [send, setSend] = useState<SendState>({ kind: "idle" });
  /** The preview a result is about, so a restart onto another Metro clears it. */
  const previewKeyRef = useRef<string | null>(null);
  /** The newest preview's id (`expoPreviewId`), sent back so a restart since is refused. */
  const previewIdRef = useRef<string | null>(null);

  useEffect(() => {
    setRunning(false);
    setProjectName(null);
    setSend({ kind: "idle" });
    previewKeyRef.current = null;
    if (!laneId || hidden) return undefined;
    let cancelled = false;
    let timer: number | null = null;
    const poll = async () => {
      try {
        const { servers } = await window.ade.iosSimulator.expoPreviewStatus({ laneId }, pinRef.current);
        if (cancelled) return;
        const newest = newestExpoServer(servers);
        // The machine is part of the key: the same pid and port elsewhere is another preview.
        const key = newest ? `${pinKey}|${expoPreviewId(newest)}` : null;
        previewIdRef.current = newest ? expoPreviewId(newest) : null;
        if (key !== previewKeyRef.current) {
          previewKeyRef.current = key;
          setSend({ kind: "idle" });
        }
        // An app only a development build can open has nothing for Expo Go to show.
        setRunning(Boolean(newest) && newest?.supportsExpoGo !== false);
        setProjectName(newest ? newest.appName ?? newest.projectDir.split(/[\\/]/).filter(Boolean).pop() ?? null : null);
      } catch {
        // A machine that cannot answer has nothing to send; the pane says why elsewhere.
        if (!cancelled) setRunning(false);
      }
      if (!cancelled) timer = window.setTimeout(() => { void poll(); }, POLL_MS);
    };
    void poll();
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [hidden, laneId, pinKey, pinRef]);

  if (!laneId || !running) return null;

  const sendToPhone = async () => {
    setSend({ kind: "sending" });
    const key = previewKeyRef.current;
    let result: AppleExpoSendToPhoneResult;
    try {
      result = await window.ade.iosSimulator.expoSendToPhone({ laneId, previewId: previewIdRef.current, chatSessionId }, pinRef.current);
    } catch (error) {
      captureError(error, { level: "warning", handled: true, fingerprint: ["apple", "expo-send-to-phone"] });
      if (previewKeyRef.current === key) setSend({ kind: "refused", message: "Couldn't send it. Try again." });
      return;
    }
    if (previewKeyRef.current !== key) return;
    setSend(result.ready ? { kind: "sent", inChat: result.chatCardPosted === true } : { kind: "refused", message: result.message ?? "Couldn't send it. Try again.", detail: result.detail ?? null });
  };

  const name = projectName ?? "This app";
  // The card is in the chat only when the brain says it landed; else the
  // lane's tools on the phone hold the same button.
  const sentLine = (inChat: boolean): string => (inChat
    ? "Sent. On your iPhone, open this chat and tap Open on this iPhone."
    : `Sent. In ${BRAND.NAME} on your iPhone, open this lane's tools.`);
  let sentence = `Open ${name} in Expo Go on your iPhone.`;
  if (send.kind === "sent") sentence = sentLine(send.inChat);
  else if (send.kind === "refused") sentence = send.message;
  // What the button does, for the person who wonders (hover).
  const how = chatSessionId
    ? `Posts an Open on this iPhone card in this chat. On your iPhone it opens ${name} in Expo Go, live from this computer.`
    : `On your iPhone, this lane's tools in ${BRAND.NAME} get an Open on this iPhone button for ${name}.`;

  return (
    <div
      data-apple-expo-phone=""
      className="flex min-w-0 flex-wrap items-center gap-2 border-b border-border bg-surface px-3 py-2 font-sans text-xs text-fg"
    >
      <DeviceMobile size={16} weight="duotone" className="shrink-0 text-accent" aria-hidden />
      <span className={cn("min-w-0 flex-[1_1_14rem]", send.kind !== "refused" && "truncate whitespace-nowrap")} role="status" aria-live="polite" title={send.kind === "idle" ? how : undefined}>
        {sentence}
        {send.kind === "refused" && send.detail ? (
          <details className="mt-1 text-muted-fg">
            <summary className="cursor-pointer">Details</summary>
            {send.detail}
          </details>
        ) : null}
      </span>
      <Button
        variant={send.kind === "sent" ? "outline" : "primary"}
        size="sm"
        casing="sentence"
        className="ml-auto min-h-8"
        disabled={send.kind === "sending"}
        onClick={() => { void sendToPhone(); }}
      >
        {send.kind === "sending" ? "Sending…" : send.kind === "sent" ? "Send again" : "Send to my iPhone"}
      </Button>
    </div>
  );
}

/**
 * The same bar where there is no simulator pane to hold it: a Windows or Linux
 * lane's iOS tool, where Metro still runs. Null with no machine to ask.
 */
export function LaneExpoPhoneBar({ laneId, chatSessionId = null, runtimePin }: { laneId: string | null; chatSessionId?: string | null; runtimePin: OpenProjectBinding | null }) {
  const pin = useDeviceMachinePin(runtimePin);
  const pinRef = useRef<OpenProjectBinding | null>(pin);
  pinRef.current = pin;
  if (!pin || !laneId) return null;
  return <AppleExpoPhoneBar laneId={laneId} chatSessionId={chatSessionId} pinRef={pinRef as MutableRefObject<OpenProjectBinding>} pinKey={pin.key} hidden={false} />;
}
