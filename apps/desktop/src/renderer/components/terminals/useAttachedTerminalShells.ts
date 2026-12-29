import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { OpenProjectBinding } from "../../../shared/types";
import { isFreshSince } from "../../lib/parkedFreshness";
import { useProjectPageShown } from "../../lib/projectPageShown";
import { getWorkTerminalShellCount, subscribeWorkTerminalShells } from "./workTerminalShells";

export type AttachedTerminalShells = {
  /**
   * The count the terminal PANEL shows, or null when no panel is mounted for
   * this owner. The panel publishes on every tab change, so this moves in the
   * same commit that draws a new shell.
   */
  panelCount: number | null;
  /**
   * Titles of the owner's shells that are running or still marked active, from
   * the terminal list. Null while disabled, before the first read, or after a
   * failed read.
   */
  titles: string[] | null;
};

/** How long the first read of a chat on another computer waits after the switch. */
const REMOTE_FIRST_READ_DELAY_MS = 300;

/**
 * The shells attached to one chat or CLI session.
 *
 * Attached shells have no status event of their own, so the list is read again
 * whenever one could have changed: a session is created or deleted, a PTY
 * exits, or the panel count changes. It is not a poll: every read has a cause.
 * The panel count is a trigger too, because when the panel unmounts the count
 * goes back to null and the list becomes the only answer.
 *
 * `refreshKey` is an extra trigger for callers that know a fresh read is due
 * (the Work tools pane passes the active tool). Pass `enabled: false` while the
 * machine is offline so nothing is read.
 */
export function useAttachedTerminalShells(
  ownerId: string | null | undefined,
  runtimePin: OpenProjectBinding | null,
  { enabled = true, refreshKey = null }: { enabled?: boolean; refreshKey?: unknown } = {},
): AttachedTerminalShells {
  const owner = ownerId ?? null;
  const pageShown = useProjectPageShown();
  const panelCount = useSyncExternalStore(
    subscribeWorkTerminalShells,
    () => getWorkTerminalShellCount(owner),
    () => null,
  );
  const [titlesState, setTitlesState] = useState<{ owner: string; titles: string[] } | null>(null);
  const pinRef = useRef(runtimePin);
  pinRef.current = runtimePin;
  const pinKey = runtimePin?.key ?? null;
  const firstReadRef = useRef<{ chatKey: string; dueAt: number } | null>(null);
  const lastReadRef = useRef<{
    chatKey: string;
    epoch: number;
    panelCount: number | null;
    refreshKey: unknown;
    at: number;
  } | null>(null);
  const detachedWhileParkedRef = useRef(false);
  const active = enabled && Boolean(owner);
  const live = active && pageShown;

  const [epoch, setEpoch] = useState(0);
  useEffect(() => {
    if (!pageShown && lastReadRef.current != null) {
      detachedWhileParkedRef.current = true;
    }
  }, [pageShown]);

  useEffect(() => {
    // The shells live on the chat's machine; none known means no feed.
    // Parked surfaces drop subscriptions so hidden tabs never poll `terminal.list`.
    const feedPin = pinRef.current;
    if (!live || !feedPin) return undefined;
    const bump = () => setEpoch((value) => value + 1);
    const disposers: Array<(() => void) | undefined> = [
      window.ade?.sessions?.onChanged?.(bump, feedPin),
      window.ade?.pty?.onExit?.(bump, feedPin),
    ];
    return () => {
      for (const dispose of disposers) dispose?.();
    };
  }, [live, pinKey]);

  useEffect(() => {
    if (!active || !owner) {
      // Discarding titles on brief offline/owner clear must also clear
      // freshness so a reconnect within 5s re-reads instead of staying null.
      lastReadRef.current = null;
      detachedWhileParkedRef.current = false;
      setTitlesState(null);
      return undefined;
    }
    if (!pageShown) {
      // Keep the last known titles warm while parked; cancel any pending read timer.
      return undefined;
    }
    const terminal = window.ade?.terminal;
    const pin = pinRef.current;
    if (!terminal?.list || !pin) return undefined;
    const chatKey = `${pinKey}\u0000${owner}`;
    const last = lastReadRef.current;
    const explicitTriggerChanged = last != null && (
      last.epoch !== epoch
      || last.panelCount !== panelCount
      || !Object.is(last.refreshKey, refreshKey)
    );
    const needsRead = !last
      || last.chatKey !== chatKey
      || explicitTriggerChanged
      || detachedWhileParkedRef.current
      || !isFreshSince(last.at);
    if (!needsRead) {
      return undefined;
    }
    let cancelled = false;
    const readShells = () => {
      void terminal.list({ chatSessionId: owner, limit: 20 }, pin)
        .then((sessions) => {
          if (cancelled) return;
          detachedWhileParkedRef.current = false;
          lastReadRef.current = { chatKey, epoch, panelCount, refreshKey, at: Date.now() };
          setTitlesState({
            owner,
            titles: sessions
              .filter((session) => session.status === "running" || session.active)
              .map((session) => session.title),
          });
        })
        .catch(() => {
          if (!cancelled) setTitlesState(null);
        });
    };
    // Over the relay the first read of a chat waits, so it does not contend with
    // `chat.openBundle` and never goes out for a chat the person only clicked
    // through. The wait counts from the switch: a busy chat bumps `epoch` more
    // often than the delay, and a new wait each time would never end.
    if (pin.kind === "remote") {
      if (firstReadRef.current?.chatKey !== chatKey) {
        firstReadRef.current = { chatKey, dueAt: performance.now() + REMOTE_FIRST_READ_DELAY_MS };
      }
      const wait = firstReadRef.current.dueAt - performance.now();
      if (wait > 0) {
        const timer = window.setTimeout(readShells, wait);
        return () => {
          cancelled = true;
          window.clearTimeout(timer);
        };
      }
    }
    readShells();
    return () => {
      cancelled = true;
    };
    // `panelCount`, `epoch` and `refreshKey` are triggers, not inputs.
  }, [active, epoch, owner, pageShown, panelCount, pinKey, refreshKey]);

  const titles = active && owner && titlesState?.owner === owner ? titlesState.titles : null;
  return { panelCount, titles };
}

/**
 * The shell count from whichever source can see the shells. A mounted panel's
 * count wins, because it is the list on screen; else the `terminal.list`
 * titles. Null when neither measured anything.
 */
export function attachedShellCount(titles: readonly string[] | null, panelCount: number | null): number | null {
  return panelCount ?? titles?.length ?? null;
}

/** Does the owner have at least one attached shell? */
export function hasAttachedTerminalShell({ panelCount, titles }: AttachedTerminalShells): boolean {
  return (attachedShellCount(titles, panelCount) ?? 0) > 0;
}
