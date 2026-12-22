import { useEffect, useState } from "react";
import type { ChatEventWait } from "../../../shared/chatEventWait";
import { useTabCopyPin } from "../../state/repositoryScope";
import { EventWaitRows } from "./EventWaitRows";
import { showToast } from "../app/toast/toastStore";
import { useNavigate } from "react-router-dom";
import { ArrowRight } from "@phosphor-icons/react";
import { Button } from "../ui/Button";
import { WebhookOverview } from "./WebhookOverview";
import { eyebrowCls } from "./webhookSurface";
import { BRAND } from "../../../shared/brand";

export function ProductionAutomationsComingSoon() {
  const navigate = useNavigate();

  return (
    <div className="flex h-full min-h-0 flex-col overflow-y-auto bg-bg text-fg">
      <div className="mx-auto flex w-full max-w-4xl flex-1 flex-col justify-center gap-8 px-6 py-12">
        <section className="flex max-w-2xl flex-col gap-4">
          <span className="inline-flex w-fit items-center gap-2 rounded-md border border-fg/[0.08] bg-fg/[0.03] px-2.5 py-1 text-[11px] font-medium text-muted-fg/70">
            <span className="h-1.5 w-1.5 rounded-full bg-muted-fg/50" aria-hidden />
            Disabled
          </span>
          <div>
            <h1 className="text-[26px] font-semibold leading-tight text-fg">Automations are disabled on this build.</h1>
            <p className="mt-3 max-w-[58ch] text-[13px] leading-6 text-muted-fg/75">
              This runtime was started with DAEX_DISABLE_AUTOMATIONS set, so automation rules, webhook ingress, and agent
              automation commands are switched off. Unset the flag and restart {BRAND.NAME} to turn them back on.
            </p>
          </div>
        </section>

        <div className="flex flex-wrap items-center gap-3">
          <Button size="md" variant="primary" onClick={() => navigate("/lanes")}>
            Open lanes
            <ArrowRight size={13} weight="bold" />
          </Button>
        </div>
      </div>
    </div>
  );
}

/**
 * The web client cannot build or run automations (they run on the user's
 * computer), but it can show what each webhook URL is doing.
 */
function WebActiveWaits() {
  const pin = useTabCopyPin();
  const [snapshot, setSnapshot] = useState<{ key: string; rows: ChatEventWait[] }>();
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!pin) return;
    let active = true;
    void window.ade.agentChat.listEventWaits({}, pin).then(rows => {
      if (active) setSnapshot({ key: pin.key, rows });
    }).catch(error => {
      if (!active) return;
      console.warn("web.event_wait_load_failed", error);
      setSnapshot(undefined);
    });
    return () => { active = false; };
    // A copy is identified by its key, never reload on object churn.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pin?.key, revision]);
  if (!pin || snapshot?.key !== pin.key) return null;
  const cancel = async ({ sessionId, id }: ChatEventWait) => {
    try {
      await window.ade.agentChat.cancelEventWait({ sessionId, id }, pin);
      setRevision(value => value + 1);
    } catch (error) {
      console.warn("web.event_wait_cancel_failed", error);
      showToast({ tone: "error", title: "Couldn’t cancel this wait" });
    }
  };
  return (
    <section className="flex flex-col gap-2">
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-semibold">Active waits</h2>
        <Button size="sm" onClick={() => setRevision(value => value + 1)}>Refresh</Button>
      </div>
      {snapshot.rows.length ? <EventWaitRows waits={snapshot.rows} onCancel={cancel} />
        : <p className="text-xs text-muted-fg">No chats are waiting for events.</p>}
    </section>
  );
}

export function WebAutomationsOverview() {
  return (
    <div className="flex h-full min-h-0 flex-col overflow-y-auto bg-bg text-fg">
      <div className="mx-auto flex w-full max-w-4xl flex-col gap-5 px-6 py-10">
        <div>
          <div className={eyebrowCls}>Automations</div>
          <h1 className="mt-1.5 text-[15px] font-semibold tracking-[-0.01em] text-fg">Webhooks</h1>
          <p className="mt-1 max-w-[62ch] text-[12.5px] leading-[1.45] text-muted-fg">
            Automations run in {BRAND.NAME} on your computer. Here you can see each webhook&apos;s URL and every request that rang it,
            including the ones {BRAND.NAME} skipped and why. To make or change one, open Automations in {BRAND.NAME} on your computer.
          </p>
        </div>
        <WebActiveWaits />
        <WebhookOverview />
      </div>
    </div>
  );
}
