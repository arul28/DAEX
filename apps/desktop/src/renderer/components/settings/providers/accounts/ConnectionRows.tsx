/**
 * The account's saved API connections inside a coding tool's Accounts box. The
 * key is saved once: a row here is a reference to it, and Manage opens the
 * editor the API keys page uses. Any tool's page can draw these rows
 * (`HarnessConnectionRows`), or pass its own state (`ConnectionRows`).
 */
import { CaretDown, Key, PlugsConnected } from "@phosphor-icons/react";
import { useCallback, useId, useState } from "react";
import type { ApiConnection } from "../../../../../shared/apiConnections";
import { BRAND } from "../../../../../shared/brand";
import type { ConnectionHarness, ConnectionSelection } from "../../../../../shared/connectionPreferences";
import { nativeKeyStorageKey, type NativeKeyRef } from "../../../../../shared/nativeKeyLink";
import { confirmDialog } from "../../../ui/dialog";
import { Banner } from "../../../ui/notice/Banner";
import { useSettingsMachineScope } from "../../SettingsMachineScope";
import { ApiConnectionEditor } from "../connections/ApiConnectionEditor";
import { maskedKeyTail } from "../connections/apiConnection";
import { linkedKeyLabel } from "../connections/connectionProviders";
import { KeyPlaceProvider, useKeyPlace, type KeyPlace } from "../keys/useAccountProviderKeys";
import { signInMachineWords } from "../signInSheetParts";
import { SignInCard } from "./ApiKeyAccountCard";
import { defaultNeedsConfirm, isSelectedConnection, type HarnessConnection } from "./connectionChoices";
import { ConnectionOffNote, ConnectionSwitch } from "./connectionParts";
import { useHarnessConnections, type HarnessConnections } from "./useHarnessConnections";
import "../machineFirst.css";

/** What makes a connection the default. DAEX Cloud asks first, because new chats there then bill this key. */
export async function confirmConnectionDefault(connections: HarnessConnections, entry: HarnessConnection): Promise<ConnectionSelection | null> {
  if (!entry.row.revision) return null;
  // The choice is for the connection as it is now, so its revision goes with it.
  const selection: ConnectionSelection = { source: entry.source, id: entry.id, keyVersion: entry.row.revision };
  if (!connections.onCloud) return selection;
  const ok = await confirmDialog({
    title: `Use ${entry.row.name} for new Cloud chats?`,
    message: `New chats you start on ${BRAND.CLOUD_NAME} use this key, even when a subscription is signed in. ${entry.source === "opencode-go" ? "OpenCode bills them to its Go plan." : `${entry.row.openCodeConsole ? "OpenCode" : entry.sourceLabel} bills them per use.`} Existing chats, Scouts, Lead chats and automations keep their own choice.`,
    confirmLabel: "Use for new Cloud chats",
  });
  return ok ? selection : null;
}

export function ConnectionRows({ connections, defaultBlockedReason = null, onMakeDefault }: {
  connections: HarnessConnections;
  /** Why none of them can be the default now. */
  defaultBlockedReason?: string | null;
  /** A page with more to change (Smart balance) runs the write itself. */
  onMakeDefault?: (selection: ConnectionSelection) => void | Promise<unknown>;
}) {
  const listId = useId();
  const [adding, setAdding] = useState(false);
  const [asking, setAsking] = useState(false);
  /** Empty: a new key. */
  const [editor, setEditor] = useState<{ connection?: ApiConnection; link?: NativeKeyRef } | null>(null);
  const closeEditor = useCallback(() => setEditor(null), []);
  const { used, addable, linkable, apiDefault, apiDefaultStale, lockedReason, onCloud } = connections;
  // Elsewhere an account card takes the default back. These tools have none, so the key itself must let go.
  const canClear = onCloud || connections.harness === "copilot" || connections.harness === "opencode";
  const saved = addable.length + linkable.length;
  const makeDefault = async (entry: HarnessConnection) => {
    setAsking(true);
    try {
      const selection = await confirmConnectionDefault(connections, entry);
      if (selection) await (onMakeDefault ? onMakeDefault(selection) : connections.makeDefault(selection));
    } finally {
      setAsking(false);
    }
  };
  return (
    <>
      {used.map((entry) => {
        const { row, id, problem } = entry;
        const on = connections.enabled(id);
        const chosen = isSelectedConnection(apiDefault, entry);
        const active = chosen && on && !problem && !apiDefaultStale;
        const blocked = problem ?? lockedReason ?? (!on ? "Turn it on to make it the default." : defaultBlockedReason
          ?? (!row.revision ? "Couldn’t verify this key." : null));
        return (
          <SignInCard
            key={`${id}:${entry.source}`}
            name={row.name}
            mask
            tail={maskedKeyTail(row.keyTail)}
            icon={<PlugsConnected size={14} aria-hidden />}
            inUse={active}
            muted={!on || problem !== null}
            badge={active ? (onCloud ? "New Cloud chats" : "Default") : chosen ? (apiDefaultStale ? "Confirm default" : "Default can't start") : null}
            badgeTone={active ? "accent" : "warning"}
            selectLabel={chosen && apiDefaultStale ? "Confirm" : "Make default"}
            onSelect={chosen && !apiDefaultStale ? null : () => void makeDefault(entry)}
            blockedReason={chosen && !apiDefaultStale ? problem : blocked}
            reasonSaid={problem === null && !on}
            busy={asking || connections.saving}
            tags={(
              <>
                {entry.sourceLabel === row.name ? null : <span className="kit-tag" data-ph-mask="">{entry.sourceLabel}</span>}
                <span className="ade-pv-signcard-note">
                  {entry.models === 1 ? "1 model" : `${entry.models} models`}{!row.keyTail ? "" : entry.source === "opencode-go" ? " · Billed to your Go plan" : " · Billed per use"}
                </span>
                {entry.chatOnly ? <span className="kit-tag" title="The tool's own terminal command can't use this key.">Chats only</span> : null}
              </>
            )}
            actions={(
              <>
                {!row.revision && <button type="button" className="kit-btn" data-size="sm" disabled={connections.loading}
                  onClick={connections.refresh}>Retry</button>}
                {chosen && apiDefault && canClear ? (
                  <button type="button" className="kit-btn" data-size="sm" disabled={connections.saving || lockedReason !== null}
                    onClick={() => void connections.clearDefault(apiDefault.source)}>Stop using</button>
                ) : null}
                <button type="button" className="kit-btn" data-size="sm" aria-label={`Manage ${row.name}`} onClick={() => setEditor({ connection: row })}>Manage</button>
                <ConnectionSwitch connections={connections} id={id} name={row.name} blockedReason={problem} />
              </>
            )}
          >
            {chosen && apiDefaultStale ? <span className="ade-pv-signcard-note">It may have changed after you made it the default. New chats wait until you confirm it.</span> : null}
            {row.openCodeConsole && used.some((other) => other.id === id && other.source !== entry.source)
              ? <span className="ade-pv-signcard-note">The same key also pays for {entry.source === "opencode" ? "Go" : "Zen pay-as-you-go"}. The switch covers both.</span> : null}
            {!on && !problem ? <ConnectionOffNote connections={connections} id={id} /> : null}
          </SignInCard>
        );
      })}
      <div className="ade-cx-more">
        {saved ? (
          <button type="button" className="ade-pv-keysheet-link" aria-expanded={adding} aria-controls={listId} onClick={() => setAdding(!adding)}>
            Use a saved key here ({saved}) <CaretDown size={11} weight="bold" aria-hidden />
          </button>
        ) : null}
        <button type="button" className="ade-pv-keysheet-link" disabled={!connections.signedIn}
          title={connections.signedIn ? undefined : `Sign in to ${BRAND.NAME} to add an API key.`} onClick={() => setEditor({})}>Add API key</button>
      </div>
      <div id={listId} className="ade-cx-addable" hidden={!adding || !saved}>
        {addable.map(({ row, sourceLabel }) => (
          <SignInCard key={row.id} muted mask name={row.name} icon={<Key size={14} aria-hidden />}
            tags={<span className="ade-pv-signcard-note" data-ph-mask="">{sourceLabel === row.name ? "Saved in API keys" : sourceLabel}</span>}
            actions={<button type="button" className="kit-btn" data-size="sm" aria-label={`Set up ${row.name}`} onClick={() => setEditor({ connection: row })}>Set up</button>} />
        ))}
        {linkable.map(({ source: { nativeKeyRef }, label }) => (
          <SignInCard key={nativeKeyStorageKey(nativeKeyRef)} muted mask name={linkedKeyLabel(nativeKeyRef)} icon={<Key size={14} aria-hidden />}
            tags={<span className="ade-pv-signcard-note">{label}</span>}
            actions={<button type="button" className="kit-btn" data-size="sm" aria-label={`Set up ${linkedKeyLabel(nativeKeyRef)}`} onClick={() => setEditor({ link: nativeKeyRef })}>Set up</button>} />
        ))}
      </div>
      {editor ? <ApiConnectionEditor connection={editor.connection} link={editor.link} harness={connections.harness} onClose={closeEditor} /> : null}
    </>
  );
}

/** What is wrong with an API connection that new chats are set to use. Null: nothing, or the default is not one. */
export function ConnectionProblems({ connections }: { connections: HarnessConnections }) {
  const { apiDefault, apiDefaultRow, error, lockedReason, loading, readFailed } = connections;
  return (
    <>
      {error && !readFailed ? <Banner layout="inline" model={{
        id: "connection-change", tone: "error", title: error,
        actions: [{ label: "Retry", variant: "secondary", onClick: connections.refresh }],
      }} /> : null}
      {lockedReason && readFailed ? (
        <Banner layout="inline" model={{
          id: "connection-read", tone: "warning", title: lockedReason, detail: "Refresh to change access for new chats.",
          actions: [{ label: "Retry", variant: "secondary", onClick: connections.refresh }],
        }} />
      ) : lockedReason ? <span className="ade-pv-signcard-note">{lockedReason}</span> : null}
      {apiDefault && !apiDefaultRow && !loading && !lockedReason ? (
        <Banner layout="inline" model={{
          id: "connection-default-gone", tone: "warning", title: "The key new chats were set to use is not available anymore.",
          detail: "New chats wait until you clear this default or choose another one.",
          actions: [{ label: "Clear default", variant: "secondary", busy: connections.saving,
            onClick: () => void connections.clearDefault(apiDefault.source) }],
        }} />
      ) : null}
    </>
  );
}

/**
 * The computer's own default and the account's saved one can part: an older
 * DAEX, a terminal or another device changed one of them. New chats then wait,
 * so the page says it and one press agrees on what the computer uses now. The
 * same press confirms a key that is not the version the person agreed to.
 */
export function DefaultMismatch({ connections, current, currentLabel, savedLabel }: {
  connections: HarnessConnections;
  /** What the computer uses. Null: something that isn't a saved choice, such as Smart balance. */
  current: ConnectionSelection | null;
  currentLabel: string;
  savedLabel: string | null;
}) {
  const { savedDefault, apiDefault, loading, lockedReason, saving, placeName } = connections;
  // An API connection is the default by itself: the computer's registry has no entry for it.
  if (!savedDefault || apiDefault || loading || lockedReason) return null;
  const same = savedDefault.id === current?.id;
  if (same && !defaultNeedsConfirm(savedDefault, current?.keyVersion)) return null;
  const missingVersion = current?.id.startsWith("key:") && !current.keyVersion;
  return (
    <Banner layout="inline" model={{
      id: "connection-default-differs", tone: "warning",
      title: same ? `Confirm the API key that new chats on ${placeName} use.` : `The default on ${placeName} doesn't match the one saved in your account.`,
      detail: missingVersion ? "Update DAEX on this computer and save the key again to confirm its version."
        : same ? "It may have changed after you made it the default. New chats wait until you confirm it." : `It uses ${currentLabel}. Your account has ${savedLabel ?? "another connection"}. New chats wait until you confirm one.`,
      actions: missingVersion ? [] : [{
        label: same ? "Confirm key" : `Use ${currentLabel}`, variant: "secondary", busy: saving,
        onClick: () => void (current ? connections.makeDefault(current) : connections.clearDefault(savedDefault.source)),
      }],
    }} />
  );
}

/** The rows with their own state, for a page that only knows its tool (Copilot, OpenCode). */
export function HarnessConnectionRows({ harness, ...rows }: { harness: ConnectionHarness } & Omit<Parameters<typeof ConnectionRows>[0], "connections">) {
  const { isThisMachine, machineName } = useSettingsMachineScope();
  const place = useKeyPlace();
  const connections = useHarnessConnections({
    harness, machineKey: place.whereKey,
    placeName: place.kind === "cloud" ? BRAND.CLOUD_NAME : signInMachineWords(isThisMachine, machineName),
  });
  return (
    <div className="ade-pv-signcards">
      <ConnectionProblems connections={connections} />
      <ConnectionRows connections={connections} {...rows} />
    </div>
  );
}

/** The tools whose own page has no Accounts box for saved keys. */
export type KeyCardHarness = "copilot" | "opencode";
export const isKeyCardHarness = (id: string): id is KeyCardHarness => id === "copilot" || id === "opencode";

const KEY_CARD_NOTES: Record<KeyCardHarness, string> = {
  copilot: "A chat uses your GitHub sign-in unless you choose one of these keys in the model picker or make it the default.",
  opencode: "The model you choose says what pays for the chat. These keys are apart from the providers you connect in OpenCode itself.",
};

/** The account's saved keys on the page of Copilot or OpenCode, for one place. The tool's own sign-in keeps its own card. */
export function HarnessKeysCard({ harness, place }: { harness: KeyCardHarness; place: KeyPlace }) {
  return (
    <section className="kit-card" aria-label="Saved API keys">
      <header className="kit-card-head"><Key size={14} /> Saved API keys</header>
      <div className="kit-card-body" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        <span className="ade-pv-signcard-note">{KEY_CARD_NOTES[harness]}</span>
        <KeyPlaceProvider value={place}><HarnessConnectionRows harness={harness} /></KeyPlaceProvider>
      </div>
    </section>
  );
}
