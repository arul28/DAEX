import { useEffect, useRef, useState, type ElementType, type ReactNode } from "react";
import { DesktopTower, DeviceMobile, DeviceTablet, Folder, PencilSimple } from "@phosphor-icons/react";
import { BRAND } from "../../../../shared/brand";
import { attentionDeviceDisplayName, type AttentionAccountDevice } from "../../../../shared/types";
import { relativeWhen } from "../../../lib/format";
import type { ActivitySettingsModel, NotificationScopeCollection } from "../ActivitySettingsControls";
import { PhoneNameField } from "../PhoneNameField";
import { ModernRow, ModernRows, SettingsMoreRow, SettingsToggle } from "../primitives";
import { ScopedEvents } from "./EventRows";

/**
 * One project, computer or phone: a switch for all of it, and its own events.
 * A project's or computer's switch is about what comes from it; a phone's is
 * about what is sent to it. A muted one still shows in Activity.
 */
export function TargetsLine({ model }: { model: ActivitySettingsModel }) {
  const { machines, phones, phonesFailed, phonesLoading, scopedEventsAvailable: scoped } = model;
  const projects = model.projectScopesAvailable ? model.projects : [];
  const projectMuted = (id: string) => model.preferences.projects[id]?.notificationsEnabled === false;
  const muted = projects.filter(({ projectId }) => projectMuted(projectId)).length
    + machines.filter(({ machineKey }) => model.machineMuted(machineKey)).length
    + phones.filter(({ deviceId }) => !model.phoneNotificationsEnabled(deviceId)).length;
  const own = (["projects", "machines", "devices"] as const).reduce((count, collection) =>
    count + Object.values(model.preferences[collection]).filter((scope) => Object.keys(scope?.eventPolicies ?? {}).length > 0).length, 0);
  const value = model.loading ? null
    : [muted ? `${muted} muted` : null, own ? `${own} with ${own === 1 ? "its" : "their"} own events` : null].filter(Boolean).join(", ") || "The same for all";
  const nothing = !phonesLoading && !phonesFailed && !machines.length && !phones.length && !projects.length;
  return (
    <SettingsMoreRow title="One project, computer or phone" value={value} entryIds={["activity.machines"]} anchor="activity-machines">
      <ModernRows>
        {nothing ? <ModernRow title="Nothing here yet" hint="A project or computer shows here when it has something in Activity." /> : null}
        {projects.map(({ projectId, name }) => (
          <TargetRow
            key={projectId}
            model={model}
            collection="projects"
            id={projectId}
            icon={Folder}
            name={name}
            hint={projectMuted(projectId) ? "Muted" : "Project"}
            toggleLabel={`Notify me about ${name}`}
            checked={!projectMuted(projectId)}
            events={scoped}
            onChange={(on) => void model.updateScope("projects", projectId, { notificationsEnabled: on })}
          />
        ))}
        {machines.map(({ machineKey, name, online }) => (
          <TargetRow
            key={machineKey}
            model={model}
            collection="machines"
            id={machineKey}
            icon={DesktopTower}
            name={name}
            hint={model.machineMuted(machineKey) ? "Muted" : online ? "Computer, online" : "Computer, offline"}
            toggleLabel={`Notify me about ${name}`}
            checked={!model.machineMuted(machineKey)}
            events={scoped}
            onChange={(on) => void model.setMachineMuted(machineKey, !on)}
          />
        ))}
        {phonesLoading ? <ModernRow title="Loading your phones…" /> : null}
        {phones.map((phone) => <PhoneRow key={phone.deviceId} model={model} phone={phone} events={scoped} />)}
        {phonesFailed ? (
          <ModernRow
            title="Couldn't load your phones"
            hint="Try again in a moment."
            control={<button type="button" className="ade-modern-btn" data-size="sm" onClick={model.retryPhones}>Try again</button>}
          />
        ) : null}
      </ModernRows>
    </SettingsMoreRow>
  );
}

function TargetRow({ model, collection, id, icon: Icon, name, nameAction, editor, hint, toggleLabel, checked, disabled = false, events, onChange }: {
  model: ActivitySettingsModel;
  collection: NotificationScopeCollection;
  id: string;
  icon: ElementType;
  name: string;
  /** Beside the name: the phone's rename button. */
  nameAction?: ReactNode;
  /** In place of the name while it is being edited. */
  editor?: ReactNode;
  hint: string;
  toggleLabel: string;
  checked: boolean;
  disabled?: boolean;
  /** The account service takes events for one scope. */
  events: boolean;
  onChange: (on: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const busy = model.busy || model.savingTargets.has(`${collection}:${id}`);
  return (
    <ModernRow
      title={(
        <span className="ade-nt-name">
          <Icon size={14} aria-hidden />
          {editor ?? <><span title={name}>{name}</span>{nameAction}</>}
        </span>
      )}
      hint={model.loadFailed ? "This setting didn't load" : hint}
      control={(
        <>
          {events ? (
            <button type="button" className="ade-modern-btn" data-size="sm" aria-expanded={open} aria-label={`Events for ${name}`} onClick={() => setOpen((now) => !now)}>
              {open ? "Close" : "Events"}
            </button>
          ) : null}
          <SettingsToggle label={toggleLabel} checked={checked} disabled={busy || disabled} onChange={onChange} />
        </>
      )}
    >
      {open ? <ScopedEvents model={model} collection={collection} id={id} /> : null}
    </ModernRow>
  );
}

/** One phone, with its name editable when the account service stores one. */
function PhoneRow({ model, phone, events }: { model: ActivitySettingsModel; phone: AttentionAccountDevice; events: boolean }) {
  const name = attentionDeviceDisplayName(phone);
  const allPhonesOff = !model.account.notificationsEnabled;
  const enabled = model.phoneNotificationsEnabled(phone.deviceId);
  const seen = phone.lastSeenAt ? `, seen ${relativeWhen(phone.lastSeenAt)}` : "";
  const renameBusy = model.busy || model.signedOut || model.savingTargets.has(`devices:${phone.deviceId}:name`);
  const [renaming, setRenaming] = useState(false);
  const pencil = useRef<HTMLButtonElement>(null);
  const focusPencil = useRef(false);
  const editorBox = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (renaming || !focusPencil.current) return;
    focusPencil.current = false;
    pencil.current?.focus();
  }, [renaming]);
  const saveName = (customName: string | null) => {
    void model.renameDevice(phone, customName).then((saved) => {
      if (!saved) return;
      // Each phone saves on its own, so the person may be in another phone's
      // field by now: the pencil gets the focus back only from this field, or
      // when it fell to nothing while the field was locked.
      const active = document.activeElement;
      focusPencil.current = !active || active === document.body || Boolean(editorBox.current?.contains(active));
      setRenaming(false);
    });
  };
  const canRename = model.deviceNamesAvailable;
  return (
    <TargetRow
      model={model}
      collection="devices"
      id={phone.deviceId}
      icon={phone.kind === "tablet" ? DeviceTablet : DeviceMobile}
      name={name}
      nameAction={canRename ? (
        <button
          ref={pencil}
          type="button"
          className="ade-modern-btn ade-nt-pencil"
          data-variant="ghost"
          aria-label={`Rename ${name}`}
          title={`Rename ${name}`}
          disabled={renameBusy}
          onClick={() => setRenaming(true)}
        >
          <PencilSimple size={13} weight="bold" />
        </button>
      ) : undefined}
      editor={canRename && renaming ? (
        <span ref={editorBox} style={{ display: "contents" }}>
          <PhoneNameField
            phone={phone}
            busy={renameBusy}
            onSave={saveName}
            onCancel={() => { focusPencil.current = true; setRenaming(false); }}
          />
        </span>
      ) : undefined}
      hint={allPhonesOff ? "“Send to my phone” is off"
        : !enabled ? "Muted"
          : model.phoneHasNotificationsEnabled(phone.deviceId) ? `Phone${seen}`
            : `Notifications are off in ${BRAND.NAME} on this phone`}
      toggleLabel={`Send notifications to ${name}`}
      checked={enabled && !allPhonesOff}
      disabled={allPhonesOff}
      events={events}
      onChange={(on) => void model.setPhoneNotificationsEnabled(phone.deviceId, on)}
    />
  );
}
