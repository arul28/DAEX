import { useEffect, useMemo, useState } from "react";
import { CheckCircle } from "@phosphor-icons/react";
import { localAttentionTimeZone } from "../../../../shared/attention/attentionScope";
import { BRAND } from "../../../../shared/brand";
import { DEFAULT_ATTENTION_PREFERENCES } from "../../../../shared/types/attention";
import { isMac } from "../../../lib/platform";
import { isWebClientMode } from "../../../lib/webClientMode";
import { Banner } from "../../ui/notice";
import { DOCK_BADGE_SCOPE_OPTIONS, ESCALATION_OPTIONS, useActivitySettings, type ActivitySettingsModel } from "../ActivitySettingsControls";
import {
  ModernRow,
  ModernRows,
  ModernSection,
  SettingsLead,
  SettingsMore,
  SettingsMoreRow,
  SettingsSegmented,
  SettingsSelect,
  SettingsToggle,
} from "../primitives";
import { EventLines } from "./EventRows";
import { NotchLine } from "./NotchLine";
import { clockWords, inWindow, QuietRing } from "./QuietRing";
import { SoundsLine } from "./SoundsLine";
import { TargetsLine } from "./TargetsLine";
import "./notificationsPage.css";

/** Settings › Notifications: when DAEX stays quiet, what tells you, and where. */
export function NotificationsPage() {
  const model = useActivitySettings({ includeDevices: true });
  const { account, accountBusy: busy, updateAccount } = model;
  const onWeb = isWebClientMode();
  const badge = DOCK_BADGE_SCOPE_OPTIONS.find((option) => option.value === account.dockBadgeScope)?.label ?? "";
  return (
    <div className="ade-settings-stack">
      {model.error ? (
        <Banner
          layout="inline"
          model={{
            id: "notifications-settings-error",
            // Signed out, the only error is "sign in first": not a failure.
            tone: model.signedOut ? "warning" : "error",
            title: model.error,
            actions: model.loadFailed ? [{ label: "Try again", onClick: model.retryLoad }] : undefined,
            report: model.signedOut ? false : { surface: "notifications_settings" },
          }}
        />
      ) : model.signedOut ? (
        <Banner
          layout="inline"
          model={{
            id: "notifications-signed-out",
            tone: "info",
            title: "Sign in to change these",
            detail: `They follow your ${BRAND.NAME} account. Sounds and the notch work without it.`,
          }}
        />
      ) : null}

      <QuietHours model={model} />

      <ModernSection
        group="Events"
        title="What tells you"
        actions={model.saved ? (
          <span className="ade-nt-saved" role="status"><CheckCircle size={13} weight="fill" aria-hidden /> Saved</span>
        ) : null}
      >
        <ModernRows>
          <EventLines model={model} />
        </ModernRows>
      </ModernSection>

      <ModernSection group="Delivery" title="Where it reaches you">
        <ModernRows>
          <ModernRow
            anchor="focus-suppression"
            title={`Quiet while you look at ${BRAND.NAME}`}
            hint="Activity lists it, and nothing pops up."
            control={<SettingsToggle label={`Quiet while you look at ${BRAND.NAME}`} checked={account.desktopFirstEnabled} disabled={busy} onChange={(desktopFirstEnabled) => updateAccount({ desktopFirstEnabled })} />}
          />
          <ModernRow
            anchor="phone-notifications"
            title="Send to my phone"
            hint={`Through the ${BRAND.NAME} app.`}
            control={<SettingsToggle label="Send to my phone" checked={account.notificationsEnabled} disabled={busy} onChange={(notificationsEnabled) => updateAccount({ notificationsEnabled })} />}
          />
          <ModernRow
            anchor="phone-escalation"
            title="My phone gets it"
            hint={!account.notificationsEnabled ? "“Send to my phone” is off."
              : account.desktopFirstEnabled ? "If you did not see it on a computer first."
                : `Right away, because “Quiet while you look at ${BRAND.NAME}” is off.`}
            control={(
              <SettingsSelect
                ariaLabel="When my phone gets it"
                value={String(account.desktopFirstDelaySeconds)}
                options={ESCALATION_OPTIONS}
                disabled={busy || !account.notificationsEnabled || !account.desktopFirstEnabled}
                onChange={(value) => updateAccount({ desktopFirstDelaySeconds: Number(value) })}
              />
            )}
          />
          <ModernRow
            anchor="live-activities"
            title="Running agents on my lock screen"
            hint="As iPhone Live Activities."
            control={<SettingsToggle label="Running agents on my lock screen" checked={account.liveActivitiesEnabled} disabled={busy} onChange={(liveActivitiesEnabled) => updateAccount({ liveActivitiesEnabled })} />}
          />
          <SoundsLine model={model} />
        </ModernRows>
      </ModernSection>

      <SettingsMore>
        <TargetsLine model={model} />
        {onWeb ? null : <NotchLine />}
        <SettingsMoreRow
          title={onWeb ? "Privacy" : "Privacy and app badge"}
          value={model.loading ? null : [account.hideDetails ? "Text hidden" : "Text shown", onWeb ? null : `badge counts ${badge.toLowerCase()}`].filter(Boolean).join(", ")}
          entryIds={["activity.hide-details", "activity.dock-badge"]}
        >
          <ModernRows>
            <ModernRow
              anchor="activity-hide-details"
              title="Hide what agents say"
              hint="Notifications and the lock screen show a short, private summary."
              control={<SettingsToggle label="Hide what agents say" checked={account.hideDetails} disabled={busy} onChange={(hideDetails) => updateAccount({ hideDetails })} />}
            />
            {onWeb ? null : (
              <ModernRow
                anchor="activity-dock-badge"
                title={isMac ? "Dock badge counts" : "App badge counts"}
                hint="Work that waits for you."
                control={(
                  <SettingsSegmented
                    ariaLabel={isMac ? "Dock badge counts" : "App badge counts"}
                    value={account.dockBadgeScope}
                    options={DOCK_BADGE_SCOPE_OPTIONS}
                    disabled={busy}
                    onChange={(dockBadgeScope) => updateAccount({ dockBadgeScope })}
                  />
                )}
              />
            )}
          </ModernRows>
        </SettingsMoreRow>
      </SettingsMore>
    </div>
  );
}

const zoneName = (zone: string) => zone.split("/").pop()?.replace(/_/g, " ") ?? zone;

/** The minute of the day it is now in a time zone, kept current while the page is open. */
function useMinuteNow(timeZone: string): number {
  const read = () => {
    try {
      const parts = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: timeZone || undefined }).formatToParts(new Date());
      const part = (type: string) => Number(parts.find((entry) => entry.type === type)?.value ?? 0);
      return part("hour") * 60 + part("minute");
    } catch {
      const now = new Date();
      return now.getHours() * 60 + now.getMinutes();
    }
  };
  const [, tick] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(() => tick((count) => count + 1), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  return read();
}

function QuietHours({ model }: { model: ActivitySettingsModel }) {
  const { account, accountBusy: busy, updateAccount } = model;
  const quiet = account.quietHours;
  const localZone = useMemo(() => localAttentionTimeZone(), []);
  const now = useMinuteNow(quiet.timeZone || localZone);
  const usual = DEFAULT_ATTENTION_PREFERENCES.account.quietHours;
  const untouched = quiet.timeZone === usual.timeZone && quiet.startMinute === usual.startMinute && quiet.endMinute === usual.endMinute;
  const save = (patch: Partial<typeof quiet>) => updateAccount({ quietHours: { ...quiet, ...patch } });
  const quietNow = quiet.enabled && inWindow(now, quiet.startMinute, quiet.endMinute);
  const fact = !quiet.enabled ? "Quiet hours are off"
    : quietNow ? `Quiet now, until ${clockWords(quiet.endMinute)}`
      : `Quiet from ${clockWords(quiet.startMinute)} to ${clockWords(quiet.endMinute)}`;
  return (
    <div id="quiet-hours" data-settings-anchor="quiet-hours">
      <SettingsLead
        beside
        art={<QuietRing start={quiet.startMinute} end={quiet.endMinute} on={quiet.enabled} disabled={busy} onChange={({ start, end }) => save({ startMinute: start, endMinute: end })} />}
        fact={fact}
        sub={quiet.enabled
          ? "Nothing pops up then, on computers or phones. Activity still lists it. Drag an end to change it."
          : "Turn them on to stop notifications at night, on computers and phones."}
        action={(
          <>
            <SettingsToggle
              label="Quiet hours"
              checked={quiet.enabled}
              disabled={busy}
              onChange={(enabled) => save({ enabled, timeZone: enabled && untouched ? localZone : quiet.timeZone })}
            />
            {quiet.enabled ? (
              <span className="ade-nt-times">
                <TimeField label="Quiet starts" value={quiet.startMinute} disabled={busy} onChange={(startMinute) => save({ startMinute })} />
                to
                <TimeField label="Quiet ends" value={quiet.endMinute} disabled={busy} onChange={(endMinute) => save({ endMinute })} />
              </span>
            ) : null}
          </>
        )}
      >
        {/* Schedules from before DAEX stored the zone read as UTC. */}
        {quiet.enabled && quiet.timeZone && quiet.timeZone !== localZone ? (
          <div className="ade-lead-sub">
            In {zoneName(quiet.timeZone)} time.{" "}
            <button type="button" className="ade-modern-btn" data-variant="link" disabled={busy} onClick={() => save({ timeZone: localZone })}>
              Use {zoneName(localZone)} time
            </button>
          </div>
        ) : null}
      </SettingsLead>
    </div>
  );
}

function TimeField({ label, value, disabled, onChange }: { label: string; value: number; disabled: boolean; onChange: (minute: number) => void }) {
  const text = `${String(Math.floor(value / 60) % 24).padStart(2, "0")}:${String(value % 60).padStart(2, "0")}`;
  const [draft, setDraft] = useState(text);
  useEffect(() => { setDraft(text); }, [text]);
  const commit = (raw: string) => {
    const match = /^(\d{1,2}):(\d{2})/.exec(raw);
    if (!match) {
      setDraft(text);
      return;
    }
    const next = (Number(match[1]) * 60 + Number(match[2])) % 1440;
    if (next !== value) onChange(next);
  };
  return (
    <input
      type="time"
      aria-label={label}
      value={draft}
      disabled={disabled}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={(event) => commit(event.currentTarget.value)}
      onKeyDown={(event) => {
        if (event.key === "Enter") {
          event.currentTarget.blur();
        } else if (event.key === "Escape") {
          setDraft(text);
          event.currentTarget.blur();
        }
      }}
      className="ade-settings-time"
    />
  );
}
