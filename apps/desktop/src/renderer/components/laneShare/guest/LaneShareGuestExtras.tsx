import React from "react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { ArrowUp, BellRinging, CaretDown, Check, Hourglass } from "@phosphor-icons/react";
import type { LaneShareRights } from "../../../../shared/laneShareRights";
import type { LaneShareReceivedEntry } from "../../../../shared/types/laneShare";
import { logRendererDebugEvent } from "../../../lib/debugLog";
import { MENU_CONTENT_CLASS, MENU_ITEM_CLASS } from "../../ui/paneMenuTokens";
import { Z_LAYERS } from "../../ui/zLayers";
import { laneShareRightsPreset } from "../laneShareModel";
import { LANE_SHARE_ROLES, LaneShareAvatar, laneShareRoleGuestHint, laneShareRoleLabel, laneShareRoleOf, type LaneShareRole } from "../laneShareIdentity";
import { laneShareGuestConnection, laneShareGuestProblem } from "./laneShareGuestStore";

/**
 * The guest's side of a share, around the lane itself:
 *
 * - a welcome card the first time they open it: who shared it, the access
 *   they have and what that lets them do, in a few plain lines;
 * - "Ask for more access": one upgrade request at a time, the owner answers it
 *   (the directory allows one a day per share);
 * - "Wake": when the lane's computer is off. A cloud lane whose owner lets
 *   guests wake it starts; otherwise the owner is asked.
 */

function roleOfEntry(entry: LaneShareReceivedEntry, rights: LaneShareRights | null): LaneShareRole | "custom" {
  return laneShareRoleOf(rights ? laneShareRightsPreset(rights) : entry.preset);
}

/** What the access lets them do, from the rights the host sent (or none yet). */
function canDoLines(rights: LaneShareRights | null, ownerLabel: string): string[] {
  if (!rights) return [];
  const lines: string[] = [];
  if (rights.see.chats) lines.push("Read the lane's chats as they happen");
  if (rights.speak.send) lines.push("Send messages to its agents");
  else if (rights.speak.drafts) lines.push(`Comment and write drafts for ${ownerLabel} to send`);
  else if (rights.speak.comment) lines.push("Comment on replies");
  if (rights.run.startChats) lines.push("Start new chats in the lane");
  if (rights.see.shells) lines.push("Watch its terminals (read only)");
  return lines.slice(0, 4);
}

const welcomedKey = (grantId: string) => `ade.laneShare.welcomed.${grantId}`;

export function LaneShareGuestWelcome({
  entry,
  rights,
  ownerLabel,
  laneName,
}: {
  entry: LaneShareReceivedEntry;
  rights: LaneShareRights | null;
  ownerLabel: string;
  laneName: string;
}) {
  const [hidden, setHidden] = React.useState(() => {
    try {
      return window.localStorage.getItem(welcomedKey(entry.grantId)) === "1";
    } catch {
      return false;
    }
  });
  if (hidden) return null;
  const role = roleOfEntry(entry, rights);
  const lines = canDoLines(rights, ownerLabel);
  const dismiss = () => {
    setHidden(true);
    try {
      window.localStorage.setItem(welcomedKey(entry.grantId), "1");
    } catch {
      // Private mode: the card comes back next time.
    }
  };
  return (
    <section className="ade-ls-welcome" aria-label={`Welcome to ${laneName}`} data-testid="lane-share-guest-welcome">
      <LaneShareAvatar person={{ name: ownerLabel, seed: (entry.giverLabel ?? ownerLabel).toLowerCase() }} size={32} />
      <div className="ade-ls-welcome-body">
        <h2 className="ade-ls-welcome-title">{ownerLabel} shared {laneName} with you</h2>
        <p className="ade-ls-welcome-sub">
          You have {laneShareRoleLabel(role)} access. The lane runs on {ownerLabel}'s computer; nothing is copied to yours.
        </p>
        {lines.length ? (
          <ul className="ade-ls-welcome-list">
            {lines.map((line) => (
              <li key={line}><Check size={12} weight="bold" aria-hidden />{line}</li>
            ))}
          </ul>
        ) : null}
      </div>
      <button type="button" className="kit-btn" data-size="sm" onClick={dismiss}>Got it</button>
    </section>
  );
}

/**
 * Ask the owner for a bigger role. Hidden at Collaborate (nothing bigger to
 * ask for here; a custom share asks for Collaborate).
 */
/** How often a waiting ask for more access is read again. */
const ASKED_REFRESH_MS = 30_000;

export function LaneShareAskForMore({
  entry,
  rights,
  ownerLabel,
}: {
  entry: LaneShareReceivedEntry;
  rights: LaneShareRights | null;
  ownerLabel: string;
}) {
  const role = roleOfEntry(entry, rights);
  const order: LaneShareRole[] = ["view", "feedback", "collaborate"];
  const above = role === "custom" ? LANE_SHARE_ROLES.filter((option) => option.role === "collaborate") : LANE_SHARE_ROLES.filter((option) => order.indexOf(option.role) > order.indexOf(role));
  const [asked, setAsked] = React.useState<{ role: LaneShareRole } | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [problem, setProblem] = React.useState<string | null>(null);

  // An upgrade waiting for the owner shows as asked. While one waits it is
  // read again (and when the access changes), so the chip goes once the
  // owner answers, yes or no.
  const waiting = asked !== null;
  // A read that started before an ask was sent can't undo it.
  const readSeq = React.useRef(0);
  React.useEffect(() => {
    let alive = true;
    const check = () => {
      const seq = ++readSeq.current;
      void window.ade.laneShareGuest.myRequests().then((requests) => {
        if (!alive || seq !== readSeq.current) return;
        const open = requests.find((request) => request.grantId === entry.grantId && request.kind === "upgrade" && request.state === "pending");
        const wanted = open ? laneShareRoleOf(open.wantedPreset) : null;
        setAsked(wanted ? { role: wanted === "custom" ? "collaborate" : wanted } : null);
      }).catch((error) => {
        logRendererDebugEvent("lane_share.guest_my_requests_failed", { error: error instanceof Error ? error.message : String(error) });
      });
    };
    check();
    const timer = waiting ? window.setInterval(check, ASKED_REFRESH_MS) : null;
    return () => {
      alive = false;
      if (timer !== null) window.clearInterval(timer);
    };
  }, [entry.grantId, entry.preset, waiting]);

  if (above.length === 0) return null;
  if (asked) {
    return (
      <span className="ade-ls-asked-chip" title={`${ownerLabel} sees your request in their Share menu.`} data-testid="lane-share-asked-more">
        <Hourglass size={12} aria-hidden />
        Asked for {laneShareRoleLabel(asked.role)}
      </span>
    );
  }

  const ask = async (next: LaneShareRole) => {
    const preset = LANE_SHARE_ROLES.find((option) => option.role === next)?.preset;
    if (!preset) return;
    setBusy(true);
    setProblem(null);
    try {
      await window.ade.laneShareGuest.knock({ grantId: entry.grantId, wantedPreset: preset });
      readSeq.current += 1;
      setAsked({ role: next });
    } catch (error) {
      setProblem(laneShareGuestProblem(error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <DropdownMenu.Root modal={false}>
        <DropdownMenu.Trigger asChild disabled={busy}>
          <button type="button" className="kit-btn kit-btn-ghost" data-size="sm" title={problem ?? undefined} data-testid="lane-share-ask-more">
            <ArrowUp size={13} />
            {busy ? "Asking…" : "Ask for more access"}
            <CaretDown size={10} weight="bold" aria-hidden />
          </button>
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content className={MENU_CONTENT_CLASS} align="end" sideOffset={4} style={{ zIndex: Z_LAYERS.dialogPopover, maxWidth: 300 }}>
            {above.map((option) => (
              <DropdownMenu.Item key={option.role} className={MENU_ITEM_CLASS} onSelect={() => { void ask(option.role); }}>
                <span className="flex min-w-0 flex-col py-0.5">
                  <span>Ask for {option.label}</span>
                  <span className="text-[11px] leading-snug text-fg/55">{laneShareRoleGuestHint(option.role, ownerLabel)}</span>
                </span>
              </DropdownMenu.Item>
            ))}
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>
      {problem ? <span className="ade-ls-line" data-tone="crit" role="alert">{problem}</span> : null}
    </>
  );
}

/** The lane's computer is off: wake it (a cloud lane that allows it) or ask the owner to. */
export function LaneShareGuestWake({ grantId, ownerLabel }: { grantId: string; ownerLabel: string }) {
  const [busy, setBusy] = React.useState(false);
  const [result, setResult] = React.useState<{ text: string; tone: "ok" | "crit" | null } | null>(null);
  const wake = async () => {
    setBusy(true);
    setResult(null);
    try {
      const answer = await window.ade.laneShareGuest.wake({ grantId });
      switch (answer.outcome) {
        case "woken":
        case "awake":
          setResult({ text: answer.minutesLeftToday != null ? `Waking it. ${answer.minutesLeftToday} min of guest wake time left today.` : "Waking it. This takes a minute.", tone: "ok" });
          laneShareGuestConnection(grantId)?.reconnect();
          break;
        case "asked":
          setResult({ text: `Asked ${ownerLabel} to wake it. It connects here when they do.`, tone: null });
          break;
        case "not_cloud":
          setResult({ text: `${ownerLabel}'s computer is off. The lane comes back when they open it.`, tone: null });
          break;
        default:
          setResult({ text: answer.message || "It can't be woken right now.", tone: "crit" });
      }
    } catch (error) {
      setResult({ text: laneShareGuestProblem(error).message, tone: "crit" });
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      {result ? <span className="ade-ls-line" data-tone={result.tone ?? undefined} role={result.tone === "crit" ? "alert" : "status"}>{result.text}</span> : null}
      {result?.tone === "ok" || result?.tone === null ? null : (
        <button
          type="button"
          className="kit-btn kit-btn-primary"
          data-size="sm"
          disabled={busy}
          title={`Starts the lane's cloud computer right away if ${ownerLabel} lets guests wake it; otherwise asks ${ownerLabel} to.`}
          onClick={() => { void wake(); }}
          data-testid="lane-share-guest-wake"
        >
          <BellRinging size={13} />
          {busy ? "Asking…" : "Ask to wake"}
        </button>
      )}
    </>
  );
}
