import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { ChatCircleText, Copy, HourglassMedium, WebhooksLogo, X } from "@phosphor-icons/react";
import type { AutomationWebhookEndpoint, OpenProjectBinding } from "../../../shared/types";
import { BRAND } from "../../../shared/brand";
import { copyTextToClipboard } from "../../lib/launchPromptClipboard";
import { plainErrorText } from "../../lib/plainError";
import { useMinuteClock } from "../../hooks/useMinuteClock";
import { machineBlockedReason } from "../../state/laneMachineRouting";
import { showToast } from "../app/toast/toastStore";
import { openCtoChat } from "../cto/ctoNavigation";
import { Button } from "../ui/Button";
import { cn } from "../ui/cn";
import { Banner } from "../ui/notice";
import { cardCls } from "./designTokens";
import { Section } from "./builder/RuleBuilder";
import { eventWaitOwner } from "./EventWaitList";
import { EventWaitFacts, EventWaitGlyph } from "./EventWaitRows";
import { canCancelEventWait, eventWaitSentence, eventWaitStatus, eventWaitTime, isActiveEventWait } from "./eventWaitPresentation";
import { sourceDef, sourceForTriggerType } from "./triggerCatalog";
import type { EventWaitEntry } from "./useEventWaits";
import { panelCls, toneTextCls } from "./webhookSurface";

/** The private address of a wait for a webhook, read from its own computer when the wait is opened. */
function WebhookAddress({ hookId, pin }: { hookId: string; pin: OpenProjectBinding }) {
  const [endpoint, setEndpoint] = useState<AutomationWebhookEndpoint | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    setEndpoint(null);
    setError(null);
    window.ade.automations.webhooks.getEndpoint({ hookId }, pin).then(
      (next) => { if (!cancelled) setEndpoint(next); },
      (cause: unknown) => { if (!cancelled) setError(plainErrorText(cause, `${BRAND.NAME} couldn't read the webhook's URL.`)); },
    );
    return () => { cancelled = true; };
    // Keyed on the pin's key, not the object.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hookId, pin.key]);
  const url = endpoint?.url ?? null;
  const problem = error ?? (endpoint && !url ? endpoint.setupError ?? "This webhook has no public URL." : null);
  return (
    <Section icon={WebhooksLogo} title="Webhook URL" hint="The first call to it wakes the chat, then the URL stops working">
      {problem ? (
        <Banner layout="inline" model={{ id: "event-wait-webhook", tone: "warning", title: problem }} />
      ) : (
        <div className="flex items-center gap-1.5">
          <code className={cn(panelCls, "min-w-0 flex-1 select-all break-all px-2.5 py-1.5 font-mono text-[11px] text-fg")}>
            {url ?? "Loading…"}
          </code>
          <Button
            size="sm"
            casing="sentence"
            disabled={!url}
            onClick={() => {
              if (!url) return;
              void copyTextToClipboard(url).then((ok) =>
                showToast(ok ? { tone: "success", title: "URL copied" } : { tone: "error", title: "Couldn't copy the URL" }));
            }}
          >
            <Copy size={12} />
            Copy
          </Button>
        </div>
      )}
    </Section>
  );
}

/** One wait in full: what it waits for, how far it is, and the chat it wakes. */
export function EventWaitDetail({
  entry,
  active,
  cancelling,
  onCancel,
}: {
  entry: EventWaitEntry;
  /** The page is shown: only then does the time tick. */
  active: boolean;
  cancelling: boolean;
  onCancel: () => void;
}) {
  const navigate = useNavigate();
  const { wait, machine } = entry;
  const nowMs = useMinuteClock(active && isActiveEventWait(wait));
  const status = eventWaitStatus(wait.status);
  const time = eventWaitTime(wait, nowMs);
  const blocked = machineBlockedReason(machine);
  const source = sourceDef(sourceForTriggerType(wait.event));
  const chat = `${eventWaitOwner(entry)}${machine.isThisMachine ? "" : ` on ${machine.machineName}`}`;
  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="event-wait-detail">
      <div className="shrink-0 border-b border-fg/[0.06] bg-fg/[0.02] px-5 py-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1 basis-60">
            <div className="flex min-w-0 items-center gap-2">
              <EventWaitGlyph wait={wait} />
              <h2 className="min-w-0 truncate text-[14px] font-semibold text-fg" title={wait.title}>{wait.title}</h2>
            </div>
            <div className="mt-1.5 flex flex-wrap items-center gap-x-2.5 text-[12px] text-muted-fg">
              <span className={cn("font-medium", toneTextCls[status.tone])}>{status.label}</span>
              {time ? <span>{time}</span> : null}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {canCancelEventWait(wait) ? (
              <Button
                size="sm"
                casing="sentence"
                disabled={cancelling || Boolean(blocked)}
                title={blocked ?? undefined}
                onClick={onCancel}
              >
                <X size={12} weight="bold" />
                {cancelling ? "Cancelling…" : "Cancel wait"}
              </Button>
            ) : null}
            <Button
              size="sm"
              variant="primary"
              casing="sentence"
              disabled={Boolean(blocked)}
              title={blocked ?? undefined}
              onClick={() => openCtoChat(navigate, wait.sessionId, null, machine.pin, machine.isActiveBinding)}
            >
              <ChatCircleText size={13} />
              Open chat
            </Button>
          </div>
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-3.5 px-5 py-5">
          {blocked ? (
            <Banner
              layout="inline"
              model={{ id: "event-wait-machine", tone: "warning", title: blocked, detail: "Shown as it was last read." }}
            />
          ) : null}
          <Section icon={source.icon} title={eventWaitSentence(wait)} hint={isActiveEventWait(wait) ? `Wakes ${chat} once` : `For ${chat}`}>
            <EventWaitFacts wait={wait} />
          </Section>
          {wait.hookId && wait.status === "waiting" && machine.pin && !blocked ? (
            <WebhookAddress hookId={wait.hookId} pin={machine.pin} />
          ) : null}
        </div>
      </div>
    </div>
  );
}

/** The pane while there is no wait to show. */
export function EventWaitEmptyDetail({ onNew }: { onNew: () => void }) {
  return (
    <div className="flex h-full items-center justify-center px-6">
      <div className={cn(cardCls, "max-w-md p-6 text-center")}>
        <HourglassMedium size={20} className="mx-auto text-muted-fg" aria-hidden />
        <div className="mt-3 text-[16px] font-semibold text-fg">Wake a chat when something happens</div>
        <div className="mt-2 text-[13px] leading-relaxed text-muted-fg">
          A chat can wait for PRs to merge, an issue to open or a webhook to be called. {BRAND.NAME} wakes it once, and the wait is over.
        </div>
        <div className="mt-4 flex justify-center">
          <Button size="sm" variant="primary" casing="sentence" onClick={onNew}>New wait</Button>
        </div>
      </div>
    </div>
  );
}
