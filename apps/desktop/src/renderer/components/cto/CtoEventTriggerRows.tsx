import { useCallback, useEffect, useRef, useState } from "react";
import { Copy, DotsThree, EnvelopeSimple, PaperPlaneTilt, Plugs, Trash } from "@phosphor-icons/react";
import type { AutomationWebhookListEntry, OpenProjectBinding } from "../../../shared/types";
import { webhookPresetDef } from "../../../shared/automationWebhooks";
import { useMinuteClock } from "../../hooks/useMinuteClock";
import { formatShortAgo, ipcErrorMessage } from "../../lib/format";
import { SettingsToggle } from "../settings/primitives";
import { AnchoredMenu } from "../ui/AnchoredMenu";
import { MENU_SURFACE_CLASS, MENU_WIDTH_CLASS } from "../ui/paneMenuTokens";
import { Z_LAYERS } from "../ui/zLayers";
import { confirmDialog } from "../ui/dialog";
import { cn } from "../ui/cn";
import { showToast } from "../app/toast/toastStore";
import { outcomeStyle } from "../automations/webhookSurface";
import { CtoEmptyLine } from "./ctoSettingsUi";
import { useCtoHomeBridge } from "./ctoHomeBridge";

/**
 * The event triggers that ring this chat: webhook (and inbound email)
 * automations bound to it with `--in-this-chat`. They are made by talking
 * ("tell me when a Stripe payment fails"); here they are only inspected,
 * paused, tested and deleted.
 *
 * Every row says how many deliveries ran a turn and how many were skipped
 * before any model saw them (bad signature, filtered, duplicate, cooldown,
 * paused): the skipped ones cost 0 tokens. Nothing here polls: the list
 * reloads when the chat finishes a turn (a delivery that ran is one) and
 * after each control.
 */
type CtoEventTriggerRowsProps = {
  sessionId: string | null;
  pin: OpenProjectBinding | null;
  variant: "panel" | "settings";
};

const RELOAD_DEBOUNCE_MS = 400;
const MENU_ITEM = "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12px] text-fg/85 hover:bg-[var(--kit-hover)] disabled:opacity-50";

/** "Ran 3 · skipped 41, 0 tokens" — the line that shows a quiet trigger costs nothing. */
function describeEventTriggerCounts(entry: Pick<AutomationWebhookListEntry, "stats">): string {
  const ran = entry.stats?.ran ?? 0;
  const quiet = entry.stats?.quiet ?? 0;
  if (!ran && !quiet) return "Waiting for its first event";
  const parts = [`Ran ${ran}`];
  if (quiet) parts.push(`skipped ${quiet}, 0 tokens`);
  return parts.join(" · ");
}

function sourceLabel(entry: AutomationWebhookListEntry): string {
  return entry.preset === "generic" ? "Webhook" : webhookPresetDef(entry.preset).label;
}

function EventTriggerRow({
  entry,
  variant,
  nowMs,
  busy,
  onToggle,
  onTest,
  onDelete,
}: {
  entry: AutomationWebhookListEntry;
  variant: CtoEventTriggerRowsProps["variant"];
  nowMs: number;
  busy: boolean;
  /** Each absent where this client can't change the trigger. */
  onToggle?: (enabled: boolean) => void;
  onTest?: () => void;
  onDelete?: () => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [open, setOpen] = useState(false);
  const moreRef = useRef<HTMLButtonElement | null>(null);
  const settings = variant === "settings";
  const Icon = entry.preset === "email" ? EnvelopeSimple : Plugs;
  const last = entry.lastDelivery;
  const lastLine = last
    ? `${outcomeStyle(last.outcome).label}${last.eventLabel ? ` · ${last.eventLabel}` : ""} · ${formatShortAgo(last.receivedAt, nowMs) ?? ""}`.replace(/ · $/, "")
    : null;
  const whenLine = [sourceLabel(entry), describeEventTriggerCounts(entry)].join(" · ");
  const detailsId = `event-trigger-details-${entry.ruleId}`;
  const state = !entry.enabled ? "off" : "on";
  // An email trigger is rung at its address once the relay takes mail; its URL works meanwhile.
  const address = entry.emailAddress ?? entry.url;
  const copyAddress = async () => {
    if (!address) return;
    try {
      await navigator.clipboard.writeText(address);
      showToast({ tone: "info", title: entry.emailAddress ? "Address copied" : "URL copied" });
    } catch {
      showToast({ tone: "warning", title: "Couldn't copy it" });
    }
  };

  return (
    <li
      className="ade-cto-routine"
      data-variant={variant}
      data-state={state}
      data-open={open ? "true" : undefined}
      data-event-trigger-id={entry.ruleId}
      data-testid="cto-event-trigger"
    >
      <div className="ade-cto-routine-main">
        <span className="ade-cto-routine-tile" aria-hidden>
          <Icon size={settings ? 15 : 13} />
        </span>
        <button
          type="button"
          className="ade-cto-routine-text"
          aria-expanded={settings ? open : undefined}
          aria-controls={settings ? detailsId : undefined}
          disabled={!settings}
          onClick={() => setOpen((value) => !value)}
          title={[entry.ruleName, whenLine, lastLine ? `Last: ${lastLine}` : null].filter(Boolean).join("\n")}
        >
          <span className="ade-cto-routine-title">{entry.ruleName}</span>
          <span className="ade-cto-routine-when">{whenLine}</span>
          {settings && lastLine ? <span className="ade-cto-routine-note">Last: {lastLine}</span> : null}
        </button>
        <div className="ade-cto-routine-controls">
          {onToggle ? (
            <SettingsToggle
              label={entry.enabled ? `Pause ${entry.ruleName}` : `Resume ${entry.ruleName}`}
              checked={entry.enabled}
              disabled={busy}
              onChange={(on) => onToggle(on)}
            />
          ) : null}
          {onTest || onDelete || address ? (
          <>
          <button
            ref={moreRef}
            type="button"
            className="kit-icon-btn ade-cto-routine-more"
            aria-label={`More for ${entry.ruleName}`}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            data-open={menuOpen ? "true" : undefined}
            disabled={busy}
            onClick={() => setMenuOpen((value) => !value)}
          >
            <DotsThree size={16} weight="bold" />
          </button>
          <AnchoredMenu
            open={menuOpen}
            anchorRef={moreRef}
            onClose={() => setMenuOpen(false)}
            placement="bottom-end"
            zIndex={Z_LAYERS.popover}
            className={cn(MENU_SURFACE_CLASS, MENU_WIDTH_CLASS)}
            role="menu"
          >
            {onTest && entry.ownedHere && entry.url && entry.preset !== "email" ? (
              <button type="button" role="menuitem" className={MENU_ITEM} onClick={() => { setMenuOpen(false); onTest(); }}>
                <PaperPlaneTilt size={14} /> Send test
              </button>
            ) : null}
            {address ? (
              <button type="button" role="menuitem" className={MENU_ITEM} onClick={() => { setMenuOpen(false); void copyAddress(); }}>
                <Copy size={14} /> {entry.emailAddress ? "Copy address" : "Copy URL"}
              </button>
            ) : null}
            {onDelete ? (
              <button
                type="button"
                role="menuitem"
                className={cn(MENU_ITEM, "text-[var(--kit-crit)]")}
                onClick={() => { setMenuOpen(false); onDelete(); }}
              >
                <Trash size={14} /> Delete trigger
              </button>
            ) : null}
          </AnchoredMenu>
          </>
          ) : null}
        </div>
      </div>
      {settings ? (
        <div className="ade-cto-routine-details" id={detailsId} aria-hidden={!open}>
          <div className="ade-cto-routine-details-inner">
            {entry.filters.length ? (
              <div className="ade-cto-routine-check">
                <span className="kit-eyebrow">Only when</span>
                {entry.filters.map((filter) => <code key={filter}>{filter}</code>)}
              </div>
            ) : null}
            {last?.detail ? <span className="ade-cto-routine-meta">{last.detail}</span> : null}
            <span className="ade-cto-routine-meta">
              {entry.signatureRequired
                ? entry.secretSaved ? "Signed requests only." : `Needs the signing secret ${entry.secretName ?? ""} before anything runs.`
                : "No signature required."}
              {entry.cooldownMinutes ? ` After a run, the rest of a burst waits out a ${entry.cooldownMinutes}-minute cooldown.` : ""}
            </span>
            {address ? <code className="ade-cto-routine-meta select-all break-all">{address}</code> : null}
          </div>
        </div>
      ) : null}
    </li>
  );
}

export function CtoEventTriggerRows({ sessionId, pin, variant }: CtoEventTriggerRowsProps) {
  const [entries, setEntries] = useState<AutomationWebhookListEntry[]>([]);
  const [error, setError] = useState<string | null>(null);
  // Per row, and read synchronously: a second click on a row whose call is
  // still running (a test starts an agent turn) does nothing.
  const busyRef = useRef<Set<string>>(new Set());
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(new Set());
  const nowMs = useMinuteClock(entries.length > 0);
  const bridge = useCtoHomeBridge(pin);
  const bridgeRef = useRef(bridge);
  bridgeRef.current = bridge;
  const generationRef = useRef(0);
  const hookIdsRef = useRef<ReadonlySet<string>>(new Set());
  hookIdsRef.current = new Set(entries.map((entry) => entry.hookId));

  const load = useCallback(async () => {
    const target = bridgeRef.current;
    if (!sessionId || !target) {
      setEntries([]);
      return;
    }
    const generation = generationRef.current;
    try {
      const rows = await target.listEventTriggers();
      if (generation !== generationRef.current) return;
      setEntries(rows.filter((row) => row.chatSessionId === sessionId));
      setError(null);
    } catch (err) {
      if (generation !== generationRef.current) return;
      // An older home without event triggers reads as none, not as an error.
      setEntries([]);
      const message = ipcErrorMessage(err);
      setError(message && !/unknown|not supported|unsupported/i.test(message) ? message : null);
    }
  }, [sessionId]);

  useEffect(() => {
    generationRef.current += 1;
    setEntries([]);
    void load();
    const target = bridgeRef.current;
    if (!sessionId || !target) return undefined;
    let timer: number | null = null;
    const reloadSoon = () => {
      if (timer != null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        void load();
      }, RELOAD_DEBOUNCE_MS);
    };
    const unsubscribe = target.onEvent((envelope) => {
      if (envelope.sessionId === sessionId && envelope.event.type === "done") reloadSoon();
    });
    // A skipped delivery starts no turn, so its count arrives this way.
    const unsubscribeDeliveries = target.onEventTriggerDelivery?.((hookId) => {
      if (hookIdsRef.current.has(hookId)) reloadSoon();
    });
    return () => {
      if (timer != null) window.clearTimeout(timer);
      unsubscribe();
      unsubscribeDeliveries?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, bridge?.key, load]);

  const act = async (entry: AutomationWebhookListEntry, run: () => Promise<unknown>, fallback: string) => {
    if (busyRef.current.has(entry.ruleId)) return;
    busyRef.current.add(entry.ruleId);
    setBusyIds(new Set(busyRef.current));
    setError(null);
    try {
      await run();
      await load();
    } catch (err) {
      setError(ipcErrorMessage(err) || fallback);
    } finally {
      busyRef.current.delete(entry.ruleId);
      setBusyIds(new Set(busyRef.current));
    }
  };

  if (!entries.length && !error) return null;
  const setEnabled = bridge?.setEventTriggerEnabled;
  const sendTest = bridge?.testEventTrigger;
  const deleteTrigger = bridge?.deleteEventTrigger;
  return (
    <div className="flex min-w-0 flex-col gap-2" data-testid={`cto-event-triggers-${variant}`}>
      {variant === "panel"
        ? <div className="pt-4"><h3 className="ade-cto-section-title">Event triggers</h3></div>
        : <div className="kit-eyebrow mt-5">Event triggers</div>}
      {entries.length ? (
        <ul className={cn("ade-cto-routine-list", variant === "settings" && "ade-modern-rows")} data-variant={variant}>
          {entries.map((entry) => (
            <EventTriggerRow
              key={entry.ruleId}
              entry={entry}
              variant={variant}
              nowMs={nowMs}
              busy={busyIds.has(entry.ruleId)}
              onToggle={setEnabled ? (enabled) => {
                const flip = (value: boolean) => setEntries((current) => current.map((row) => (row.ruleId === entry.ruleId ? { ...row, enabled: value } : row)));
                flip(enabled);
                void act(entry, async () => {
                  try {
                    await setEnabled({ ruleId: entry.ruleId, enabled });
                  } catch (err) {
                    // The host kept the old state: so does the switch.
                    flip(!enabled);
                    throw err;
                  }
                }, enabled ? "Couldn't resume it." : "Couldn't pause it.");
              } : undefined}
              // A paused trigger logs a test as skipped and starts nothing: no test to offer.
              onTest={sendTest && entry.enabled ? () => void act(entry, async () => {
                const result = await sendTest({ ruleId: entry.ruleId, hookId: entry.hookId });
                showToast({
                  tone: result.ok ? "info" : "warning",
                  title: result.ok ? "Test sent" : "The test didn't go through",
                  message: result.ok ? "It arrives in this chat like a real event, unless its conditions skip it. The row shows what happened." : result.response,
                });
              }, "Couldn't send the test.") : undefined}
              onDelete={deleteTrigger ? () => void (async () => {
                const confirmed = await confirmDialog({
                  title: `Delete "${entry.ruleName}"?`,
                  message: entry.preset === "email"
                    ? "The address stops working. Mail sent to it is dropped."
                    : "The URL stops working. Whatever calls it will get an error.",
                  confirmLabel: "Delete trigger",
                  cancelLabel: "Keep it",
                  destructive: true,
                });
                if (confirmed) await act(entry, () => deleteTrigger({ ruleId: entry.ruleId }), "Couldn't delete it.");
              })() : undefined}
            />
          ))}
        </ul>
      ) : null}
      {error ? <CtoEmptyLine tone="crit" hint={error}>{error}</CtoEmptyLine> : null}
    </div>
  );
}
