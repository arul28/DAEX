import { attentionEventPolicy } from "../../../../shared/attention/attentionScope";
import { ACTIVITY_EVENT_CATALOG, ACTIVITY_EVENT_GROUPS, type ActivityEventDescriptor } from "../../../../shared/activityCatalog";
import type { AttentionDeliveryPolicy, AttentionPolicyEventKind } from "../../../../shared/types/attention";
import type { ActivitySettingsModel, NotificationScopeCollection } from "../ActivitySettingsControls";
import { ModernRow, ModernRows, SettingsMoreRow, SettingsSegmented } from "../primitives";

const LEVELS: { value: AttentionDeliveryPolicy; label: string }[] = [
  { value: "off", label: "Off" },
  { value: "ambient", label: "In Activity" },
  { value: "notify", label: "Notify" },
];

/** An event's name in a list under its group's name: "Agent asks a question" is "asks a question" under Agents. */
const short = (text: string) => lower(text.replace(/^Agent /, ""));
const lower = (text: string) => (/^[A-Z][a-z]/.test(text) ? text.charAt(0).toLowerCase() + text.slice(1) : text);

function EventRow({ event, value, inherited, disabled, onChange, onInherit }: {
  event: ActivityEventDescriptor;
  value: AttentionDeliveryPolicy;
  /** It follows the setting for everything. */
  inherited?: boolean;
  disabled: boolean;
  onChange: (next: AttentionDeliveryPolicy) => void;
  onInherit?: () => void;
}) {
  return (
    <ModernRow
      title={event.label}
      hint={onInherit && !inherited ? (
        <button type="button" className="ade-modern-btn" data-variant="link" disabled={disabled} onClick={onInherit}>Use the usual setting</button>
      ) : inherited ? "The usual setting" : event.description}
      control={(
        <SettingsSegmented
          ariaLabel={event.label}
          value={value}
          // An event with no Activity row has nothing to list quietly.
          options={event.supportsAmbient ? LEVELS : LEVELS.filter((level) => level.value !== "ambient")}
          disabled={disabled}
          onChange={onChange}
        />
      )}
    />
  );
}

/** The usual setting of every event, a line for each kind with the ones that notify on it. */
export function EventLines({ model }: { model: ActivitySettingsModel }) {
  const { account, accountBusy, updateAccount } = model;
  const set = (kind: AttentionPolicyEventKind, policy: AttentionDeliveryPolicy) =>
    updateAccount({ eventPolicies: { ...account.eventPolicies, [kind]: policy } });
  return (
    <>
      {ACTIVITY_EVENT_GROUPS.map((group) => {
        const events = ACTIVITY_EVENT_CATALOG.filter((event) => event.group === group.id);
        const loud = events.filter((event) => attentionEventPolicy(account, event.kind) === "notify");
        const names = loud.slice(0, 2).map((event) => short(event.label)).join(", ");
        const value = model.loading ? null
          : loud.length === 0 ? "Quiet"
            : loud.length === events.length && events.length > 2 ? "All notify"
              : `${names.charAt(0).toUpperCase()}${names.slice(1)}${loud.length > 2 ? ` and ${loud.length - 2} more` : ""}`;
        return (
          <SettingsMoreRow
            key={group.id}
            title={group.label}
            value={value}
            entryIds={group.id === "agents" ? ["notifications.events"] : group.id === "pull_requests" ? ["notifications.pull-requests"] : []}
            anchor={group.id === "agents" ? "notification-events" : group.id === "pull_requests" ? "pull-request-notifications" : undefined}
          >
            <ModernRows>
              {events.map((event) => (
                <EventRow
                  key={event.kind}
                  event={event}
                  value={attentionEventPolicy(account, event.kind)}
                  disabled={accountBusy}
                  onChange={(next) => set(event.kind, next)}
                />
              ))}
            </ModernRows>
          </SettingsMoreRow>
        );
      })}
    </>
  );
}

function eventsFor(collection: NotificationScopeCollection): ActivityEventDescriptor[] {
  if (collection === "projects") return ACTIVITY_EVENT_CATALOG.filter((event) => event.projectScoped);
  if (collection === "devices") return ACTIVITY_EVENT_CATALOG.filter((event) => event.reach === "everywhere");
  return [...ACTIVITY_EVENT_CATALOG];
}

/** The events of one project, computer or phone. A row you don't change follows the usual setting. */
export function ScopedEvents({ model, collection, id }: { model: ActivitySettingsModel; collection: NotificationScopeCollection; id: string }) {
  const own: Partial<Record<AttentionPolicyEventKind, AttentionDeliveryPolicy | null>> = model.preferences[collection][id]?.eventPolicies ?? {};
  const busy = model.busy || model.savingTargets.has(`${collection}:${id}`);
  const set = (kind: AttentionPolicyEventKind, policy: AttentionDeliveryPolicy | null) =>
    void model.updateScope(collection, id, { eventPolicies: { [kind]: policy } });
  return (
    <div className="ade-nt-scoped">
      {eventsFor(collection).map((event) => (
        <EventRow
          key={event.kind}
          event={event}
          value={own[event.kind] ?? attentionEventPolicy(model.account, event.kind)}
          inherited={own[event.kind] == null}
          disabled={busy}
          onChange={(next) => set(event.kind, next)}
          onInherit={() => set(event.kind, null)}
        />
      ))}
    </div>
  );
}
