/** Non-secret choices shared by Settings and the new-chat picker. A choice
 * never grants access to a credential or authorizes automatic Cloud billing. */
export const CONNECTION_HARNESSES = ["claude", "codex", "antigravity", "copilot", "opencode"] as const;
export type ConnectionHarness = typeof CONNECTION_HARNESSES[number];

export function isConnectionHarness(value: unknown): value is ConnectionHarness {
  return typeof value === "string" && CONNECTION_HARNESSES.some(id => id === value);
}

/** Account IDs are local to the selected computer. Never use a display name,
 * email, endpoint or masked key to identify a connection. */
export type ConnectionId = `account:${string}` | `key:${string}:${string}` | `api:${string}`;

export type ConnectionTarget = {
  /** Account machine key, or DAEX_CLOUD_WHERE_KEY for shared Cloud preferences. */
  machineKey: string;
  harness: ConnectionHarness;
};

/** The source tab and exact connection are separate so switching tabs can
 * remember a preferred key without changing the default for new chats. */
export type ConnectionSelection = {
  source: string;
  id: ConnectionId;
  keyVersion?: string;
};

export type ConnectionTargetPreferences = ConnectionTarget & {
  disabled: ConnectionId[];
  /** Pinned independently of the last preferred key/account in a source tab. */
  defaultSelection?: ConnectionSelection;
  preferred: ConnectionSelection[];
};

export type ConnectionPreferences = {
  version: 1;
  targets: ConnectionTargetPreferences[];
};

export type ConnectionChange = ConnectionTarget & (
  | { kind: "enabled"; id: ConnectionId; enabled: boolean }
  | { kind: "default"; selection: ConnectionSelection; forNewChats: boolean }
  | { kind: "clearDefault"; source: string }
);

export function emptyConnectionPreferences(): ConnectionPreferences {
  return { version: 1, targets: [] };
}

function sameTarget(a: ConnectionTarget, b: ConnectionTarget): boolean {
  return a.harness === b.harness && a.machineKey === b.machineKey;
}

/** Only for new choices. Continuing an existing chat doesn't re-apply picker preferences. */
export function isConnectionEnabled(prefs: ConnectionPreferences, target: ConnectionTarget, id: ConnectionId): boolean {
  return !prefs.targets.find(row => sameTarget(row, target))?.disabled.includes(id);
}

/** Return the exact preference, even when unavailable. The picker must show why
 * a saved choice can't be used, never silently select a different payer. */
export function preferredConnection(prefs: ConnectionPreferences, target: ConnectionTarget, source?: string): ConnectionSelection | undefined {
  const row = prefs.targets.find(item => sameTarget(item, target));
  return source === undefined ? row?.defaultSelection : row?.preferred.find(item => item.source === source);
}

function record(input: unknown): input is Record<string, unknown> {
  return !!input && typeof input === "object" && !Array.isArray(input);
}

function identifier(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_][a-zA-Z0-9._:#-]{0,191}$/.test(value)
    && !["__proto__", "constructor", "prototype"].includes(value);
}

export function isConnectionId(value: unknown): value is ConnectionId {
  if (!identifier(value)) return false;
  if (value.startsWith("api:")) return /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value.slice(4));
  if (value.startsWith("account:")) return identifier(value.slice(8));
  const [kind, provider, ...rest] = value.split(":");
  return kind === "key" && identifier(provider) && identifier(rest.join(":"));
}

function parseTarget(value: Record<string, unknown>): ConnectionTarget | null {
  const { machineKey, harness } = value;
  return identifier(machineKey) && isConnectionHarness(harness) ? { machineKey, harness } : null;
}

const accountSources: Record<ConnectionHarness, string> = {
  claude: "claude", codex: "chatgpt", antigravity: "google", opencode: "opencode", copilot: "github",
};

function parseSelection(input: unknown, harness: ConnectionHarness): ConnectionSelection | null {
  if (!record(input)) return null;
  const { id, source, keyVersion } = input;
  if (!isConnectionId(id) || !identifier(source)) return null;
  // OpenCode keeps a distinct local sign-in for each integration. Its runtime
  // checks the integration and account together on the destination.
  if (id.startsWith("account:") && harness !== "opencode" && source !== accountSources[harness]) return null;
  if (id.startsWith("key:") && source !== id.split(":")[1]) return null;
  if (id.startsWith("api:")) {
    // Only a marked Console key may back a native paid plan. The vault checks
    // its marker and revision. A valid preference alone grants no access.
    if (source === "opencode" || source === "opencode-go") {
      if (harness !== "opencode" || keyVersion === undefined) return null;
    } else if (Object.values(accountSources).includes(source)) return null;
  }
  if (keyVersion === undefined) return { id, source };
  if (typeof keyVersion !== "string" || !/^[a-zA-Z0-9._:+/=~-]{1,256}$/.test(keyVersion)) return null;
  return { id, source, keyVersion };
}

/** A launch may name a local sign-in, or an exact, versioned Console key.
 * Generic API routes already carry their id in the OpenCode registry model. */
export function parseOpenCodeSelection(input: unknown): ConnectionSelection | null {
  const choice = parseSelection(input, "opencode");
  if (!choice) return null;
  if (choice.id.startsWith("account:")) return choice.keyVersion === undefined ? choice : null;
  return choice.id.startsWith("api:") && choice.keyVersion &&
    (choice.source === "opencode" || choice.source === "opencode-go") ? choice : null;
}

/** Rebuild untrusted objects field by field. No key values, names or endpoints
 * belong in this account-wide document. Reject malformed rows as a unit so a
 * damaged record can't silently lose a disabled connection. */
export function parseConnectionPreferences(input: unknown): ConnectionPreferences | null {
  if (!record(input) || input.version !== 1 || !Array.isArray(input.targets) || input.targets.length > 512) return null;
  const prefs = emptyConnectionPreferences();
  for (const value of input.targets) {
    if (!record(value)) return null;
    const target = parseTarget(value);
    if (!target || prefs.targets.some(row => sameTarget(row, target))) return null;
    const { disabled, preferred, defaultSelection, defaultSource } = value;
    if (!Array.isArray(disabled) || disabled.length > 256 || !disabled.every(isConnectionId)
      || new Set(disabled).size !== disabled.length || !Array.isArray(preferred) || preferred.length > 256) return null;
    const row: ConnectionTargetPreferences = { ...target, disabled: [...disabled], preferred: [] };
    for (const raw of preferred) {
      const selection = parseSelection(raw, target.harness);
      if (!selection || row.preferred.some(item => item.source === selection.source)) return null;
      row.preferred.push(selection);
    }
    if (defaultSelection !== undefined || defaultSource !== undefined) {
      const selection = defaultSelection === undefined
        ? row.preferred.find(item => item.source === defaultSource)
        : parseSelection(defaultSelection, target.harness);
      if (!selection) return null;
      row.defaultSelection = selection;
    }
    prefs.targets.push(row);
  }
  return prefs;
}

export function parseConnectionChange(input: unknown): ConnectionChange | null {
  if (!record(input)) return null;
  const target = parseTarget(input);
  if (!target) return null;
  const { kind, id, enabled, source, forNewChats } = input;
  if (kind === "enabled" && isConnectionId(id) && typeof enabled === "boolean") return { ...target, kind, id, enabled };
  if (kind === "clearDefault" && identifier(source)) return { ...target, kind, source };
  if (kind === "default" && typeof forNewChats === "boolean") {
    const selection = parseSelection(input.selection, target.harness);
    if (selection) return { ...target, kind, selection, forNewChats };
  }
  return null;
}

export function applyConnectionChange(prefs: ConnectionPreferences, change: ConnectionChange): ConnectionPreferences {
  const { machineKey, harness } = change;
  const existing = prefs.targets.find(item => sameTarget(item, change));
  const row: ConnectionTargetPreferences = existing ? { ...existing } : { machineKey, harness, disabled: [], preferred: [] };
  if (change.kind === "enabled") {
    row.disabled = row.disabled.filter(id => id !== change.id);
    if (!change.enabled) row.disabled.push(change.id);
  } else if (change.kind === "default") {
    row.preferred = row.preferred.filter(item => item.source !== change.selection.source);
    row.preferred.push(change.selection);
    if (change.forNewChats) row.defaultSelection = change.selection;
  } else if (row.defaultSelection?.source === change.source) {
    delete row.defaultSelection;
  }
  const targets = prefs.targets.filter(item => !sameTarget(item, change));
  if (row.defaultSelection || row.preferred.length || row.disabled.length) targets.push(row);
  return { version: 1, targets };
}
