import React from "react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { CaretDown, Check, Link as LinkIcon } from "@phosphor-icons/react";
import type { LaneShareLaneSettings, LaneShareLinksResult } from "../../../shared/types/laneShare";
import type { OpenProjectBinding } from "../../../shared/types";
import { BRAND } from "../../../shared/brand";
import { showToast } from "../app/toast/toastStore";
import { copyTextToClipboard } from "../../lib/launchPromptClipboard";
import { requirePin } from "../../state/repositoryScope";
import { cn } from "../ui/cn";
import { Z_LAYERS } from "../ui/zLayers";
import { SettingsToggle } from "../settings/primitives/SettingsControls";
import { MENU_CONTENT_CLASS, MENU_ITEM_CLASS, MENU_SEPARATOR_CLASS } from "../ui/paneMenuTokens";
import {
  laneSharePresetOf,
  laneShareRoleLabel,
  laneShareRoleOf,
  type LaneShareRole,
} from "./laneShareIdentity";
import { LaneShareDrawnCheck, LaneShareRoleChip } from "./laneShareRoleSeg";

const NO_PIN = "No computer with this lane is online.";
const COPIED_MS = 1_800;

type LinkMode = "knock" | "once";

export async function copyLaneShareLink(url: string, title: string | null): Promise<boolean> {
  const copied = await copyTextToClipboard(url);
  if (!copied) showToast({ tone: "error", title: "Couldn't copy the link", report: false });
  else if (title) showToast({ tone: "success", title });
  return copied;
}

export function LaneShareLinkBar({
  laneId,
  laneName,
  pin,
  links,
  onLinks,
  ensureLinks,
  role,
  roleChosen,
  disabled,
  onError,
}: {
  laneId: string;
  laneName: string;
  pin: OpenProjectBinding | null;
  links: LaneShareLinksResult | null;
  onLinks: (links: LaneShareLinksResult) => void;
  ensureLinks: () => Promise<LaneShareLinksResult | null>;
  /** The level at the top: what the link gives. */
  role: LaneShareRole;
  /** Whether the user explicitly changed the level here. */
  roleChosen: boolean;
  disabled: boolean;
  onError: (error: unknown) => void;
}) {
  const [mode, setMode] = React.useState<LinkMode>("knock");
  const [busy, setBusy] = React.useState(false);
  const [copied, setCopied] = React.useState(false);
  const [copyStamp, setCopyStamp] = React.useState(0);
  const [note, setNote] = React.useState<string | null>(null);
  const copiedTimer = React.useRef<number | null>(null);
  React.useEffect(() => () => { if (copiedTimer.current != null) window.clearTimeout(copiedTimer.current); }, []);
  const knock = links?.knock ?? null;
  const onceCount = links?.once.length ?? 0;
  const run = async <T,>(work: () => Promise<T>): Promise<T | null> => {
    setBusy(true);
    try {
      return await work();
    } catch (error) {
      onError(error);
      return null;
    } finally {
      setBusy(false);
    }
  };
  const reload = async () => { if (pin) onLinks(await window.ade.laneShare.links({ laneId }, pin)); };
  const flashCopied = () => {
    setCopied(true);
    setCopyStamp((stamp) => stamp + 1);
    if (copiedTimer.current != null) window.clearTimeout(copiedTimer.current);
    copiedTimer.current = window.setTimeout(() => setCopied(false), COPIED_MS);
  };
  /** The ask-to-join link at the level shown: reads first so a quick copy never rewrites an unread existing link. */
  const knockUrl = async (reset = false): Promise<string | null> => {
    if (!reset) {
      const latest = await ensureLinks();
      if (!latest && !roleChosen) {
        onError(new Error("Could not read this lane's share link yet. Try again."));
        return null;
      }
      const existing = latest?.knock ?? knock;
      if (existing?.url && (!roleChosen || laneShareRoleOf(existing.preset) === role)) return existing.url;
    }
    const made = await run(() => window.ade.laneShare.createLink({ laneId, kind: "knock", preset: laneSharePresetOf(role), reset }, requirePin(pin, NO_PIN)));
    if (made) await reload().catch(() => undefined);
    return made?.url ?? null;
  };
  const onceUrl = async (): Promise<string | null> => {
    const made = await run(() => window.ade.laneShare.createLink({ laneId, kind: "once", preset: laneSharePresetOf(role) }, requirePin(pin, NO_PIN)));
    if (!made) return null;
    await reload().catch(() => undefined);
    return made.url;
  };
  const copy = async () => {
    if (mode === "once") {
      const url = await onceUrl();
      if (url && await copyLaneShareLink(url, `Single-use link copied (${laneShareRoleLabel(role)}, expires in 24h).`)) flashCopied();
      return;
    }
    const url = await knockUrl();
    if (url && await copyLaneShareLink(url, null)) flashCopied();
  };
  const reset = async () => {
    const url = await knockUrl(true);
    if (url && await copyLaneShareLink(url, "New link copied. Previous link revoked.")) flashCopied();
  };
  const turnOff = async () => {
    if (!knock || !links) return;
    const done = await run(() => window.ade.laneShare.revokeLink({ linkId: knock.id }, requirePin(pin, NO_PIN)));
    if (done) {
      onLinks({ ...links, knock: null });
      await reload().catch(() => undefined);
      showToast({ tone: "success", title: "Link disabled." });
    }
  };
  const copyWithNote = async () => {
    if (note == null) return;
    const url = mode === "once" ? await onceUrl() : await knockUrl();
    if (!url) return;
    const text = note.trim() ? `${note.trim()}\n\n${url}` : url;
    const done = await copyTextToClipboard(text);
    if (!done) showToast({ tone: "error", title: "Couldn't copy", report: false });
    else {
      if (mode === "once") showToast({ tone: "success", title: `Single-use link copied (${laneShareRoleLabel(role)}, expires in 24h).` });
      setNote(null);
      flashCopied();
    }
  };
  const roleLabel = laneShareRoleLabel(role);
  const modeLabel = mode === "knock" ? "Ask to join" : "Single-use";
  const modeHint = mode === "knock"
    ? `Anyone with the link requests ${roleLabel} access. You approve each person.`
    : `First person to open gets ${roleLabel} access. Expires in 24 hours.`;
  const off = disabled || busy || !pin;
  return (
    <div className="ade-ls-linkbar" data-testid="lane-share-link-footer">
      <div className="ade-ls-linkbar-row">
        <DropdownMenu.Root modal={false}>
          <DropdownMenu.Trigger asChild disabled={off}>
            <button type="button" className="ade-ls-linkmode" title={`${modeHint}${onceCount > 0 ? ` ${onceCount} one-time link${onceCount === 1 ? "" : "s"} open.` : ""}`} aria-label={`Link: ${modeLabel}, ${roleLabel}. Change`}>
              <span className="ade-ls-linkmode-text">{modeLabel}</span>
              <LaneShareRoleChip role={role} label={roleLabel} />
              <CaretDown size={9} weight="bold" aria-hidden />
            </button>
          </DropdownMenu.Trigger>
          <DropdownMenu.Portal>
            <DropdownMenu.Content className={cn(MENU_CONTENT_CLASS, "ade-ls-role-menu")} side="bottom" align="start" sideOffset={4} style={{ zIndex: Z_LAYERS.dialogPopover }}>
              <DropdownMenu.Item className={cn(MENU_ITEM_CLASS, "items-start")} onSelect={() => setMode("knock")}>
                <span className="ade-ls-role-check" aria-hidden>{mode === "knock" ? <Check size={12} weight="bold" /> : null}</span>
                <span className="flex min-w-0 flex-col gap-0.5">
                  <span className="text-[12px] text-fg">Ask to join</span>
                  <span className="text-[11px] leading-snug text-fg/50">Anyone with the link can request access.</span>
                </span>
              </DropdownMenu.Item>
              <DropdownMenu.Item className={cn(MENU_ITEM_CLASS, "items-start")} onSelect={() => setMode("once")}>
                <span className="ade-ls-role-check" aria-hidden>{mode === "once" ? <Check size={12} weight="bold" /> : null}</span>
                <span className="flex min-w-0 flex-col gap-0.5">
                  <span className="text-[12px] text-fg">Single-use link</span>
                  <span className="text-[11px] leading-snug text-fg/50">First person to open joins immediately. Expires in 24h.</span>
                </span>
              </DropdownMenu.Item>
              <DropdownMenu.Separator className={MENU_SEPARATOR_CLASS} />
              <DropdownMenu.Item className={MENU_ITEM_CLASS} onSelect={() => setNote(`Join me on ${laneName} in ${BRAND.NAME}.`)}>
                <span className="ade-ls-role-check" aria-hidden />Copy with a note…
              </DropdownMenu.Item>
              {knock ? (
                <>
                  <DropdownMenu.Item className={MENU_ITEM_CLASS} onSelect={() => { void reset(); }}>
                    <span className="ade-ls-role-check" aria-hidden />Reset link
                  </DropdownMenu.Item>
                  <DropdownMenu.Item className={cn(MENU_ITEM_CLASS, "text-[color:var(--kit-crit)]")} onSelect={() => { void turnOff(); }}>
                    <span className="ade-ls-role-check" aria-hidden />Turn off link
                  </DropdownMenu.Item>
                </>
              ) : null}
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu.Root>
        <button
          type="button"
          className="kit-btn ade-ls-copy-btn"
          data-size="sm"
          data-copied={copied || undefined}
          disabled={off}
          onClick={() => { void copy(); }}
          data-testid="lane-share-copy-link"
        >
          <span className="ade-ls-copy-glyph" aria-hidden>
            {copied ? <LaneShareDrawnCheck key={copyStamp} size={13} /> : <LinkIcon size={13} weight="bold" />}
          </span>
          <span className="ade-ls-copy-text">{copied ? "Copied" : "Copy link"}</span>
        </button>
      </div>
      {note != null ? (
        <div className="ade-ls-note">
          <textarea
            className="kit-input ade-ls-note-input"
            value={note}
            rows={2}
            maxLength={280}
            autoFocus
            onFocus={(event) => { const end = event.currentTarget.value.length; event.currentTarget.setSelectionRange(end, end); }}
            aria-label="Note to send with the link"
            onChange={(event) => setNote(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); void copyWithNote(); }
              if (event.key === "Escape") { event.stopPropagation(); setNote(null); }
            }}
          />
          <div className="ade-ls-note-actions">
            <button type="button" className="kit-btn kit-btn-ghost" data-size="sm" onClick={() => setNote(null)}>Cancel</button>
            <button type="button" className="kit-btn kit-btn-primary" data-size="sm" disabled={busy} onClick={() => { void copyWithNote(); }}>Copy link and note</button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function LaneShareGuestWakeRow({ settings, disabled, onChange }: { settings: LaneShareLaneSettings; disabled: boolean; onChange: (guestWake: boolean) => void }) {
  const hours = settings.guestWakeMinutes / 60;
  const cap = Number.isInteger(hours) ? `${hours} h` : `${settings.guestWakeMinutes} min`;
  const used = settings.usedMinutesToday > 0 ? ` ${Math.round(settings.usedMinutesToday)} min used today.` : "";
  const hint = settings.guestWake ? `Up to ${cap} a day of awake time they start.${used}` : "Off: they can only ask you to wake it.";
  return (
    <div className="ade-ls-wake" title={hint}>
      <span className="ade-ls-wake-text">
        Allow guests to wake
        {settings.guestWake ? <span className="ade-ls-wake-cap">{cap}/day</span> : null}
      </span>
      <SettingsToggle label="Allow guests to wake this computer" checked={settings.guestWake} disabled={disabled} onChange={onChange} />
    </div>
  );
}
