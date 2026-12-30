/**
 * "iPhone work runs on Mac Studio · your pick for this lane · Change": the
 * small line that says where one kind of device work runs in this chat, and
 * the panel Change opens under it (`shared/devicePicks.ts`).
 *
 * Only a person's click reaches `setDevicePick`: "Switch now" moves this chat
 * and tells its agent, "Use next time" saves the pick and leaves this run
 * where it is.
 */
import { memo, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Desktop, DeviceMobile, SpinnerGap } from "@phosphor-icons/react";
import type { AdeCardDevicePick } from "../../../shared/adeCard";
import type { ApplePlanCardMetadata } from "../../../shared/applePlan";
import { APPLE_PLAN_CLOSED_ANSWER_KEY, APPLE_PLAN_REPLACED } from "../../../shared/applePlan";
import { BRAND } from "../../../shared/brand";
import {
  DEVICE_PICK_NOUN,
  DEVICE_PICK_QUESTION,
  DEVICE_PICK_SCOPE_LINE,
  DEVICE_PLACE_CLOUD_IPHONE,
  DEVICE_PLACE_CLOUD_LINUX,
  DEVICE_PLACE_CLOUD_MAC,
  type DevicePickKind,
  type DevicePickPanel,
  type DevicePickScope,
} from "../../../shared/devicePicks";
import { ownQuestionValue } from "../../../shared/pendingInputAnswers";
import { plainErrorText } from "../../lib/plainError";
import { CloudLogo } from "../remoteTargets/cloudBrand";
import { MachineAvatar, machineFormFactor, machinePlatform } from "../remoteTargets/MachineIdentity";
import { cn } from "../ui/cn";
import { useAgentChatApi, useChatPaneScope } from "./agentChatApi";
import { cleanOptionTitle, costText, PlaceRows, RememberScope } from "./ApplePlanCard";
import { ChatCard, CHAT_CARD_WIDTH_CLASS } from "./chatCardPrimitives";
import { chatApiPin, withChatPin } from "./chatMachinePin";
import { useChatRuntimeScope } from "./ChatRuntimeScope";
import { CardError, CardReceipt } from "./composerCardParts";
import { PromptCard, PromptCardFact } from "./PromptCard";
import "./applePlanCard.css";

const CLOUD_PLACES: readonly string[] = [DEVICE_PLACE_CLOUD_IPHONE, DEVICE_PLACE_CLOUD_MAC, DEVICE_PLACE_CLOUD_LINUX];

/** The place's own icon, small: the computer in its color, or the cloud. */
function PlaceIcon({ pick }: { pick: AdeCardDevicePick }) {
  if (CLOUD_PLACES.includes(pick.place)) return <CloudLogo size={17} />;
  if (pick.place.startsWith("expo-go")) return <DeviceMobile size={16} weight="fill" aria-hidden />;
  return (
    <MachineAvatar colorKey={pick.machineKey ?? pick.place} name={pick.label} size={20} formFactor={machineFormFactor({ name: pick.label })}
      platform={pick.kind === "android" ? machinePlatform(pick.platform) : "mac"} />
  );
}

/** The Change panel's data, and its save. Null where this chat's app or computer has no such panel. */
function useDevicePick(sessionId: string | null) {
  const scope = useChatRuntimeScope();
  const paneScope = useChatPaneScope();
  const api = useAgentChatApi();
  const pin = chatApiPin(scope.pin, paneScope != null);
  const { getDevicePick, setDevicePick } = api ?? {};
  if (!sessionId || typeof getDevicePick !== "function" || typeof setDevicePick !== "function") return null;
  return {
    read: (kind: DevicePickKind) => withChatPin(pin, (target) => getDevicePick({ sessionId, kind }, target)),
    save: (args: Omit<Parameters<typeof setDevicePick>[0], "sessionId">) => withChatPin(pin, (target) => setDevicePick({ sessionId, ...args }, target)),
  };
}

function ChangePanel({ kind, picks, onClose }: { kind: DevicePickKind; picks: NonNullable<ReturnType<typeof useDevicePick>>; onClose: () => void }) {
  const [panel, setPanel] = useState<DevicePickPanel | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [scope, setScope] = useState<DevicePickScope>("chat");
  const [saving, setSaving] = useState<"now" | "next" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const picksRef = useRef(picks);
  picksRef.current = picks;
  const rootRef = useRef<HTMLDivElement | null>(null);
  const aliveRef = useRef(true);

  const load = useCallback((keep?: { selectedId: string }) => {
    if (!keep) setError(null);
    picksRef.current.read(kind).then((next) => {
      if (!aliveRef.current) return;
      const usable = next.places.filter((place) => !place.unavailable);
      setPanel(next);
      if (keep && usable.some((place) => place.id === keep.selectedId)) return;
      // The saved scope stays; with none, this chat first, even when an older brain suggests a wider one.
      setScope(next.current?.scope ?? (next.scopes.includes("chat") ? "chat" : next.defaultScope));
      setSelectedId((usable.find((place) => place.id === next.current?.place) ?? usable.find((place) => place.recommended) ?? usable[0])?.id ?? null);
    }, (readError: unknown) => {
      if (aliveRef.current) setError(plainErrorText(readError, `${BRAND.NAME} couldn't look up the places.`));
    });
  }, [kind]);
  useEffect(() => {
    aliveRef.current = true;
    load();
    rootRef.current?.focus({ preventScroll: true });
    rootRef.current?.scrollIntoView?.({ block: "nearest" });
    return () => { aliveRef.current = false; };
  }, [load]);

  const selected = panel?.places.find((place) => place.id === selectedId) ?? null;
  const currentId = panel?.current?.place ?? null;
  const moves = selected != null && selected.id !== currentId;
  const paid = selected?.requiresSpendConsent === true;
  const save = (when: "now" | "next") => {
    if (!selected || saving) return;
    setSaving(when);
    setError(null);
    // The button names the price, so pressing it is the yes to it.
    picks.save({ kind, place: selected.id, scope, when, ...(paid ? { confirmedPrice: selected.price } : {}) }).then(onClose, (saveError: unknown) => {
      if (!aliveRef.current) return;
      setSaving(null);
      setError(plainErrorText(saveError, `${BRAND.NAME} couldn't save that.`));
      // A price or a computer may have changed since: the rows show what is true now.
      load({ selectedId: selected.id });
    });
  };
  const price = selected && paid ? ` · ${costText(selected)}` : "";
  const button = (when: "now" | "next", label: string, primary: boolean, disabled = false): ReactNode => (
    <button type="button" className="ade-pc-btn" data-kind={primary ? "primary" : undefined} data-testid={`device-pick-${when}`}
      disabled={saving != null || disabled} onClick={() => save(when)}>
      {saving === when ? <SpinnerGap size={13} className="ade-spin" /> : null}
      <span>{label}</span>
    </button>
  );

  return (
    <PromptCard
      testId="device-pick-panel"
      label={DEVICE_PICK_QUESTION[kind]}
      asker={null}
      className={cn("ade-pc-inline ade-apple-plan-card ade-device-pick-panel", CHAT_CARD_WIDTH_CLASS)}
      rootRef={rootRef}
      question={panel?.question ?? DEVICE_PICK_QUESTION[kind]}
      onClose={onClose}
      closeLabel="Close"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.defaultPrevented) return;
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}
    >
      {panel ? (
        <>
          <section className="ade-apple-plan-section">
            <PlaceRows rows={panel.places.map((place) => ({ ...place, recommended: place.recommended === true }))} label={panel.question}
              selectedId={selectedId} currentId={currentId} onSelect={setSelectedId} disabled={saving != null} />
          </section>
          <div className="ade-pc-actions">
            {moves || !currentId
              ? button("now", currentId ? `Switch now${price}` : `Use ${cleanOptionTitle(selected?.label ?? "it")}${price}`, true, !selected)
              : button("now", "Save", true, !selected || scope === panel.current?.scope)}
            {moves && currentId && scope !== "chat" ? button("next", "Use next time", false) : null}
            <RememberScope scopes={panel.scopes} value={scope} onPick={setScope} disabled={saving != null} />
          </div>
          {moves && currentId ? (
            <PromptCardFact>
              {scope === "chat"
                ? "Switch now tells the agent, and it moves over."
                : "Switch now tells the agent, and it moves over. Next time lets this chat finish where it is."}
            </PromptCardFact>
          ) : null}
        </>
      ) : error ? null : (
        <p className="ade-device-pick-loading" role="status"><SpinnerGap size={13} className="ade-spin" aria-hidden /> Looking for places…</p>
      )}
      {error ? <CardError id="device-pick-error" message={error} /> : null}
      {error && !panel ? (
        <div className="ade-pc-actions"><button type="button" className="ade-pc-btn" onClick={() => load()}>Try again</button></div>
      ) : null}
    </PromptCard>
  );
}

/** The button that opens the panel, and the panel under its row. */
function useChangePanel(kind: DevicePickKind, sessionId: string | null, label: string): { button: ReactNode; panel: ReactNode } {
  const picks = useDevicePick(sessionId);
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  if (!picks) return { button: null, panel: null };
  return {
    button: (
      <button ref={buttonRef} type="button" className="ade-device-pick-change" aria-expanded={open} data-testid="device-pick-change"
        onClick={() => setOpen((was) => !was)}>
        {label}
      </button>
    ),
    panel: open ? (
      <ChangePanel kind={kind} picks={picks} onClose={() => { setOpen(false); buttonRef.current?.focus({ preventScroll: true }); }} />
    ) : null,
  };
}

export const DevicePickLine = memo(function DevicePickLine({ pick, sessionId }: { pick: AdeCardDevicePick; sessionId: string | null }) {
  const scope = useChatRuntimeScope();
  const change = useChangePanel(pick.kind, pick.past ? null : sessionId ?? scope.sessionId, "Change");
  const said = pick.past ? null
    : pick.next ? `next time ${pick.next.label}` : pick.scope ? DEVICE_PICK_SCOPE_LINE[pick.scope] : null;
  return (
    <ChatCard skin="line" data-testid="device-pick-line" className="ade-device-pick-line" data-past={pick.past || undefined}>
      <div className="ade-device-pick-row">
        <span className="ade-device-pick-icon" aria-hidden><PlaceIcon pick={pick} /></span>
        <span className="ade-device-pick-text">
          {DEVICE_PICK_NOUN[pick.kind]} {pick.past ? "ran" : "runs"} on <b>{cleanOptionTitle(pick.label)}</b>
          {said ? <span className="ade-device-pick-said">{said}</span> : null}
          {pick.price && !pick.past ? <span className="ade-device-pick-said">{pick.price}</span> : null}
        </span>
        {change.button}
      </div>
      {change.panel}
    </ChatCard>
  );
});

/**
 * What a "Where should iPhone work run?" card leaves behind. An answer leaves
 * nothing of its own: the line DAEX writes with it says where the work runs.
 */
export function DevicePickReceipt({ card, resolution, answers, sessionId }: {
  card: ApplePlanCardMetadata;
  resolution: "accepted" | "declined" | "cancelled" | null;
  answers?: Record<string, string | string[]> | undefined;
  sessionId: string | null;
}) {
  const kind = card.where?.kind ?? "ios";
  const scope = useChatRuntimeScope();
  const replaced = ownQuestionValue(answers, APPLE_PLAN_CLOSED_ANSWER_KEY) === APPLE_PLAN_REPLACED;
  const change = useChangePanel(kind, resolution === "cancelled" && !replaced ? sessionId ?? scope.sessionId : null, "Pick a place");
  const Mark = kind === "mac" ? Desktop : DeviceMobile;
  const logo = <span className="ade-apple-plan-receipt-icon" aria-hidden><Mark size={13} weight="duotone" /></span>;
  if (resolution === null) return <CardReceipt testId="apple-plan-receipt-open" logo={logo} state="open" name={card.question} />;
  if (resolution === "accepted") return null;
  if (resolution === "declined") return <CardReceipt testId="apple-plan-receipt" logo={logo} state="not-done" name={`You said no to ${DEVICE_PICK_NOUN[kind]}`} />;
  if (replaced) return <CardReceipt testId="apple-plan-receipt-replaced" logo={logo} state="not-done" name="" before="Replaced by a newer question" />;
  return (
    <ChatCard skin="line" data-testid="device-pick-closed" className="ade-device-pick-line">
      <div className="ade-device-pick-row">
        <span className="ade-device-pick-icon" aria-hidden><Mark size={15} weight="duotone" /></span>
        <span className="ade-device-pick-text">You closed this without an answer</span>
        {change.button}
      </div>
      {change.panel}
    </ChatCard>
  );
}
