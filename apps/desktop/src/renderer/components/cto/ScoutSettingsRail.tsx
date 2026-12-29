import React from "react";
import { ArrowLeft } from "@phosphor-icons/react";
import { BRAND } from "../../../shared/brand";
import type { BotSummary } from "../../../shared/types/bots";
import { BotAvatar } from "../bots/avatar/BotAvatar";
import { botAnimalLabel } from "../bots/avatar/BotLookPicker";
import { botAnimalTrait } from "../bots/botTheme";
import type { BotHomeBadge } from "../bots/botSettingsSections";
import { SettingsRowIcon, type SettingsTone } from "../settings/primitives";
import { moveSettingsNavFocus } from "../settings/SettingsSidebar";
import { cn } from "../ui/cn";
import { CtoAvatar } from "./avatar/CtoAvatar";
import type { CtoDrawnLook } from "./ctoLook";
import "../bots/botPill.css";

/** One row of Scout Settings' rail. */
export type ScoutSettingsNavEntry = {
  id: string;
  label: string;
  description: string;
  icon: React.ReactNode;
  tone: SettingsTone;
  group: "scout" | "workspace" | "danger";
  danger?: boolean;
};

/** `heading: false`: the group is named for screen readers only. */
const NAV_GROUPS: ReadonlyArray<{ id: ScoutSettingsNavEntry["group"]; label: string; heading: boolean }> = [
  { id: "scout", label: BRAND.BOT_NOUN, heading: false },
  { id: "workspace", label: "Workspace", heading: true },
  { id: "danger", label: "Danger zone", heading: false },
];

/**
 * Scout Settings' rail, in the main Settings look (`.ade-settings-nav`): the
 * way back, the scout's identity card, then the sections in groups.
 */
export function ScoutSettingsRail({
  entries,
  activeId,
  onSelect,
  onBack,
  name,
  bot,
  look,
  accent,
  homeBadge,
}: {
  entries: ReadonlyArray<ScoutSettingsNavEntry>;
  activeId: string;
  onSelect: (id: string) => void;
  onBack: () => void;
  name: string;
  /** The scout's registry record; null for a project CTO without one yet. */
  bot: BotSummary | null;
  /** The CTO's drawn look, used when there is no scout record. */
  look: CtoDrawnLook;
  accent: string;
  homeBadge: BotHomeBadge | null;
}) {
  return (
    <div
      className="ade-settings-nav"
      onKeyDown={moveSettingsNavFocus}
      style={{
        ["--cto-accent" as string]: accent,
        ["--scout-tint" as string]: accent,
        ["--cto-accent-line" as string]: `color-mix(in srgb, ${accent} 40%, transparent)`,
      }}
    >
      <div className="ade-settings-nav-top">
        <button type="button" onClick={onBack} className="ade-settings-nav-back" title="Back to chat">
          <ArrowLeft size={14} />
          Back to chat
        </button>
      </div>

      <div className="ade-scout-settings-idcard" data-testid="bot-settings-identity-card">
        <div className="ade-scout-settings-idcard-av">
          {bot ? (
            <BotAvatar look={bot.look} size={38} hoverPlays title={`${name}, ${botAnimalLabel(bot.look.animal)}`} />
          ) : (
            <CtoAvatar look={look} state="idle" size={38} motion="static" />
          )}
        </div>
        <div className="ade-scout-settings-idcard-meta">
          <div className="ade-scout-settings-idcard-name">{name}</div>
          <div className="ade-scout-settings-idcard-sub">
            {bot ? `${botAnimalLabel(bot.look.animal)} · ${botAnimalTrait(bot.look.animal)}` : "Project CTO"}
          </div>
          {homeBadge ? (
            <span className="ade-bot-pill ade-scout-settings-idcard-badge" data-tone={homeBadge.tone}>
              {homeBadge.label}
            </span>
          ) : null}
        </div>
      </div>

      <nav aria-label={`${name} settings`} className="ade-settings-nav-list">
        {NAV_GROUPS.map((group) => {
          const groupEntries = entries.filter((entry) => entry.group === group.id);
          if (groupEntries.length === 0) return null;
          return (
            <div
              key={group.id}
              className={cn("ade-settings-nav-group", group.id === "danger" && "ade-scout-settings-nav-danger-group")}
              role="group"
              aria-label={group.label}
            >
              {group.heading ? <h2>{group.label}</h2> : null}
              {groupEntries.map((entry) => (
                <button
                  key={entry.id}
                  type="button"
                  data-settings-nav-row=""
                  aria-current={entry.id === activeId ? "page" : undefined}
                  onClick={() => onSelect(entry.id)}
                  className={cn("ade-settings-nav-row", entry.danger && "ade-scout-settings-nav-row--danger")}
                >
                  <SettingsRowIcon icon={entry.icon} tone={entry.tone} />
                  <span>{entry.label}</span>
                </button>
              ))}
            </div>
          );
        })}
      </nav>
    </div>
  );
}
