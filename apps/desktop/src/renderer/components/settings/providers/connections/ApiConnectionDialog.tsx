/**
 * Add or edit one API key. Adding goes provider, key, agents, models: some
 * providers list other models for each agent, so the agents come first.
 * Editing opens the same sections as tabs, with one Save for all of them.
 *
 * The draft never leaves this component until a check or a save. A key or a
 * header value typed for one address is dropped when the address or the API
 * format changes, so it can't be sent anywhere else.
 */
import { ConnectionSearch } from "./ConnectionSearch";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { ArrowSquareOut, CaretRight, CheckCircle, Plus, X } from "@phosphor-icons/react";
import {
  apiBase, isLoopback, OPEN_CODE_CONSOLE_BASE_URL, openCodeConsoleModelSource, responsesKeyRequired, validApiHeader, validConnectionModel, type ModelsByHarness,
} from "../../../../../shared/apiConnections";
import { BRAND } from "../../../../../shared/brand";
import { connectionSourceId } from "../../../../../shared/connectionCompatibility";
import type { ConnectionHarness } from "../../../../../shared/connectionPreferences";
import { nativeKeyEndpoint, sameNativeKey, type NativeKeyRef, type NativeKeySource } from "../../../../../shared/nativeKeyLink";
import type { NativeKeyProvider } from "../../../../../shared/types/apiCredentials";
import { DAEX_CLOUD_WHERE_KEY, DEFAULT_WHERE_SCOPE, whereAllowsMachine, type WhereScope } from "../../../../../shared/whereScope";
import { connectionModelOptions, consoleModelLabel } from "../../../../lib/connectionModelLabel";
import { openExternalUrl } from "../../../../lib/openExternal";
import { useStreamerMode } from "../../../../lib/streamerMode";
import { useCloudModelCatalog } from "../../../../state/cloudModelCatalog";
import { confirmDialog, Dialog, type DialogProps } from "../../../ui/dialog";
import { WhereScopePicker } from "../../integrations/WhereScopePicker";
import { SettingsSelect } from "../../primitives/SettingsControls";
import { keyWhereLabel } from "../keys/useAccountProviderKeys";
import {
  API_FORMATS, ConnectionError, buildModelNicknames, connectionSelectStyle, maskedKeyTail, sanitizeModelNickname,
  type ApiConnection, type ApiFormat, type ConnectionActions, type ConnectionComputer, type ConnectionDraft,
} from "./apiConnection";
import { ConnectionAgents, harnessFit } from "./ConnectionAgents";
import { ConnectionModels } from "./ConnectionModels";
import {
  CONNECTION_PROVIDERS, ConnectionMark, HARNESS_LABELS, LINKED_KEYS, connectionHarnesses, connectionHost, connectionProvider, consolePlanLabel, freshConnectionName, linkedKeyLabel,
  knownModels, providerOfConnection, type ConnectionProvider, type ConnectionProviderId,
} from "./connectionProviders";
import "./apiConnections.css";

type Section = "provider" | "connection" | "agents" | "models";
type EditorError = string | { key: string };
const EDIT_SECTIONS: readonly [Section, string][] = [["connection", "Connection"], ["agents", "Agents"], ["models", "Models"]];

/** The agents a provider can list different models for. */
const LISTED_AGENTS = ["claude", "codex"] as const;
const NO_MODELS: readonly string[] = [];

/** The key one agent keeps for itself, beside the keys of this list. */
const NATIVE_KEY_OF: Partial<Record<ConnectionProviderId, { provider: NativeKeyProvider; agent: string }>> = {
  openai: { provider: "openai", agent: "Codex" },
  anthropic: { provider: "anthropic", agent: "Claude Code" },
  gemini: { provider: "antigravity-gemini", agent: "Antigravity" },
};

type EditorDraft = Omit<ConnectionDraft, "headers" | "harnesses"> & {
  headers: { row: number; name: string; value: string }[];
};

export type ApiConnectionDialogProps = {
  existing?: ApiConnection;
  ready: boolean;
  readError: string | null;
  retryRead: () => void;
  staleLink: boolean;
  machines: readonly ConnectionComputer[];
  /** The account's computers were read. A new key for all of them waits for this. */
  machinesKnown: boolean;
  machinesError?: string | null;
  onRetryMachines?: () => void;
  actions: ConnectionActions;
  /** Names in use, so a second key of one provider gets its own. */
  names: readonly string[];
  /** Skip the provider choice. */
  startWith?: ConnectionProviderId;
  /** The agent whose page opened the Add flow. It starts on, and the person sees it before saving. */
  harness?: ConnectionHarness;
  /** Keys agents keep for themselves that a new link can point to. */
  sources?: readonly NativeKeySource[];
  /** Start with a link to this one. */
  link?: NativeKeyRef;
  /** Agents that already hold a key of their own. */
  nativeKeys?: ReadonlySet<NativeKeyProvider>;
  onNativeKey?: (provider: NativeKeyProvider) => void;
  onSaved?: (saved: ApiConnection) => void;
  onRemoved?: (id: string) => void;
  onClose: () => void;
};


function sourcesOf(sources: readonly NativeKeySource[], id: ConnectionProviderId): NativeKeySource[] {
  return sources.filter(({ nativeKeyRef }) => LINKED_KEYS[nativeKeyRef.provider].provider === id);
}

/** The key to start with. Each saved key has its own bill, so between several only the person chooses. */
function onlySource(sources: readonly NativeKeySource[], id: ConnectionProviderId): NativeKeySource | null {
  const found = sourcesOf(sources, id);
  return found.length === 1 ? found[0]! : null;
}

function sameHarnesses(a: readonly ConnectionHarness[], b: readonly ConnectionHarness[]): boolean {
  return a.length === b.length && a.every(entry => b.includes(entry));
}

function withNickname(names: Readonly<Record<string, string>>, model: string, value: string): Record<string, string> {
  const next = Object.assign(Object.create(null) as Record<string, string>, names);
  const cleaned = sanitizeModelNickname(value);
  if (cleaned) next[model] = cleaned;
  else delete next[model];
  return next;
}

/** The agents a new key starts with. A Console key is OpenCode's only. */
function startAgents(id: ConnectionProviderId | undefined, harness: ConnectionHarness | undefined): ConnectionHarness[] {
  return id === "opencode-console" ? ["opencode"] : harness ? [harness] : [];
}

export function ProviderChoices({ onPick, compact = false, harness }: {
  onPick: (id: ConnectionProviderId) => void; compact?: boolean;
  /** The agent the key is for: a provider it can never use is not offered. */
  harness?: ConnectionHarness;
}) {
  const [search, setSearch] = useState("");
  const query = search.trim().toLowerCase();
  const choices = CONNECTION_PROVIDERS.filter(entry =>
    (!compact || entry.group === "main") && (entry.id !== "opencode-console" || !harness || harness === "opencode")
    && (!query || [entry.id, entry.label, entry.hint, entry.baseUrl].some(text => text.toLowerCase().includes(query))));
  return <>
    {!compact && <ConnectionSearch label="Search providers" value={search} onChange={setSearch} />}
    {!choices.length && <p className="apc-info" role="status">No matching providers.</p>}
    {choices.length > 0 && <div className="apc-choices">
        {choices.map(entry => (
          <button key={entry.id} type="button" className="apc-choice" data-custom={entry.id === "custom" || undefined} onClick={() => onPick(entry.id)}>
            <span className="apc-choice-mark" aria-hidden>
              {entry.mark ? <ConnectionMark mark={entry.mark} name={entry.label} size={20} /> : <Plus size={16} />}
            </span>
            <span className="apc-choice-text">
              <strong>{entry.label}</strong>
              <small>{entry.id === "gemini" ? "Google AI Studio" : entry.baseUrl && entry.kind === "hosted" ? connectionHost(entry.baseUrl) : entry.hint}</small>
            </span>
            <CaretRight className="apc-choice-arrow" size={14} aria-hidden />
          </button>
        ))}
    </div>}
  </>;
}

export function ApiConnectionDialog({
  ready, readError, retryRead, staleLink,
  existing, machines, machinesKnown, machinesError, onRetryMachines, actions, names, startWith, harness, sources: allSources = [], link, nativeKeys, onNativeKey, onSaved, onRemoved, onClose,
}: ApiConnectionDialogProps) {
  const privateMode = useStreamerMode();
  // From an agent's own page its own key is no choice: a link is for the other agents.
  const sources = useMemo(() => allSources.filter(({ nativeKeyRef }) => !harness || LINKED_KEYS[nativeKeyRef.provider].harness !== harness), [allSources, harness]);
  const [provider, setProvider] = useState<ConnectionProvider | null>(() =>
    existing ? providerOfConnection(existing) : link ? connectionProvider(LINKED_KEYS[link.provider].provider)
      : startWith ? connectionProvider(startWith) : null);
  // A link holds a reference to the agent's key, never the key, and its reference never changes.
  const [linked, setLinked] = useState<NativeKeySource | null>(() => existing?.nativeKeyRef
    ? { nativeKeyRef: existing.nativeKeyRef, where: existing.where }
    : link ? sources.find(source => sameNativeKey(source.nativeKeyRef, link)) ?? null
      : startWith ? onlySource(sources, startWith) : null);
  const [section, setSection] = useState<Section>(provider ? "connection" : "provider");
  const here = machines.find(m => m.isThisMachine);
  const [draft, setDraft] = useState<EditorDraft>(() => ({
    id: existing?.id,
    name: existing?.name ?? (provider && provider.id !== "custom" ? freshConnectionName(provider.label, names) : ""),
    format: existing?.format ?? provider?.format ?? "chat",
    baseUrl: existing?.baseUrl ?? provider?.baseUrl ?? "",
    where: existing?.where ?? DEFAULT_WHERE_SCOPE,
    key: "",
    headers: existing?.headerNames.map((name, row) => ({ row, name, value: "" })) ?? [],
  }));
  const [createId] = useState(() => crypto.randomUUID());
  const [localComputer, setLocalComputer] = useState<string | null>(null);
  const [models, setModels] = useState<string[]>(existing?.models ?? []);
  const [modelInput, setModelInput] = useState("");
  const [nicknames, setNicknames] = useState<Record<string, string>>(() =>
    Object.assign(Object.create(null) as Record<string, string>, buildModelNicknames(existing?.models ?? [], existing?.modelNicknames)));
  const [harnesses, setHarnesses] = useState<readonly ConnectionHarness[]>(() =>
    existing ? connectionHarnesses(existing) : startAgents(startWith, harness));
  /** The provider's last answer, and the key and agents it is for. */
  const [list, setList] = useState<{ of: string; models: string[]; modelsByHarness?: ModelsByHarness } | null>(null);
  const [testChoice, setTestChoice] = useState(existing?.testedModel ?? "");
  const [tested, setTested] = useState(existing?.testedModel);
  const [touched, setTouched] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [busy, setBusy] = useState<"list" | "test" | "save" | null>(null);
  const [issue, setError] = useState<EditorError>();
  const error = typeof issue === "string" ? issue : undefined;
  const keyError = typeof issue === "object" ? issue : undefined;
  const keyId = useId();
  const keyRef = useRef<HTMLInputElement>(null);
  // Save can return from Models, so focus after the key input mounts.
  useEffect(() => { if (keyError) keyRef.current?.focus(); }, [keyError]);
  const nextHeader = useRef(draft.headers.length);
  const request = useRef<{ controller: AbortController; kind: "list" | "test" | "save" } | null>(null);
  const firstRef = useRef<HTMLElement | null>(null);
  useEffect(() => () => request.current?.controller.abort(), []);

  const address = apiBase(draft.baseUrl.trim());
  const local = Boolean(address && isLoopback(address));
  const azure = draft.format.startsWith("azure-");
  const changed = Boolean(existing && (draft.baseUrl.trim() !== existing.baseUrl || draft.format !== existing.format));
  const keepKey = Boolean(linked || (existing?.keyTail && !changed));
  // One key for OpenCode's own paid plans. An ordinary key for the same address stays ordinary.
  const consoleKey = existing ? existing.openCodeConsole === true : provider?.id === "opencode-console";

  // What a model list is for. Any change here makes the list, and an answer still on its way, another key's.
  const listFor = JSON.stringify([draft.format, draft.baseUrl.trim(), draft.key.trim(),
    draft.headers.map(({ name, value }) => [name.trim(), value]), [...harnesses].sort()]);
  const [firstListFor] = useState(listFor);
  const unchanged = existing !== undefined && listFor === firstListFor;
  const fresh = list?.of === listFor ? list : null;
  const listed = fresh?.models ?? NO_MODELS;
  useEffect(() => {
    if (request.current?.kind !== "list") return;
    request.current.controller.abort();
    request.current = null;
    setBusy(null);
  }, [listFor]);

  // A key saved with its own list of computers keeps that list, and only the
  // person changes it. Every other key goes to the whole account, except a
  // server on localhost (one computer) and a computer that is kept separate.
  const restricted = !linked && existing !== undefined && existing.where.mode !== "everywhere";
  const personal = machines.filter(m => m.key !== DAEX_CLOUD_WHERE_KEY);
  const localKey = localComputer ?? here?.key ?? "";
  const where: WhereScope = linked ? linked.where : restricted ? draft.where
    : local ? { mode: "only", machines: localKey ? [localKey] : [] }
      : existing ? existing.where
        : here?.keptSeparate ? { mode: "only", machines: [here.key] } : DEFAULT_WHERE_SCOPE;
  const onCloud = whereAllowsMachine(where, null, true);
  const targets = machines.filter(m => whereAllowsMachine(where, m.key, m.key === DAEX_CLOUD_WHERE_KEY, m.keptSeparate));
  const checker = local ? targets.find(m => m.isThisMachine && m.canCheck) : { key: "account", name: BRAND.NAME };
  // The account service keeps saved secrets on a save, but a localhost check
  // never goes through it and never reads a stored value.
  const localNeedsCredentials = Boolean(local && checker
    && ((keepKey && !draft.key.trim()) || draft.headers.some(h => !h.value.trim())));
  const canCheck = Boolean(checker) && !localNeedsCredentials && !linked && !consoleKey;
  // OpenCode's own list says what Zen and Go sell. It says nothing about what this key's plan includes.
  const catalog = useCloudModelCatalog(consoleKey);
  const consoleNames = useMemo(() => new Map(consoleKey
    ? (catalog.catalog?.providers.find(entry => entry.provider === "opencode")?.models ?? [])
      .flatMap(model => openCodeConsoleModelSource(model.id) ? [[model.id, consoleModelLabel(model)] as const] : [])
    : []), [catalog.catalog, consoleKey]);
  const choices = useMemo(() => consoleKey ? [...consoleNames.keys()] : linked ? knownModels(linked.nativeKeyRef.provider) : listed,
    [consoleKey, consoleNames, linked, listed]);
  const example = provider?.id === "openrouter" ? "openai/gpt-5.2" : provider?.id === "gemini" ? "gemini-2.5-flash" : undefined;
  const typed = consoleKey ? [] : modelInput.split(",").map(id => id.trim()).filter(Boolean);
  const invalidId = !consoleKey && modelInput.trim() && (!typed.length || !typed.every(validConnectionModel))
    ? azure ? "Enter a valid deployment name." : "Enter a valid model ID."
    : null;
  const modelsToSave = typed.length ? [...new Set([...models, ...typed])] : models;

  // What the provider said about each agent. The saved answer covers only the saved key, agents and models. No answer is not "none".
  const known = useMemo(() => {
    const source = linked || consoleKey ? undefined : fresh ? fresh.modelsByHarness
      : unchanged ? existing.modelsByHarness : undefined;
    return LISTED_AGENTS.flatMap(agent => harnesses.includes(agent) && source?.[agent] ? [[agent, new Set(source[agent])] as const] : []);
  }, [consoleKey, existing, fresh, harnesses, linked, unchanged]);
  const modelsByHarness = useMemo<ModelsByHarness>(() =>
    Object.fromEntries(known.map(([agent, ids]) => [agent, models.filter(id => ids.has(id))])), [known, models]);

  const row = useMemo<ApiConnection>(() => ({
    id: draft.id ?? createId, name: draft.name.trim(), format: draft.format, baseUrl: draft.baseUrl.trim(), where: draft.where, models,
    keyTail: draft.key.trim() || keepKey ? "••••" : undefined,
    headerNames: draft.headers.map(h => h.name.trim()).filter(Boolean),
    ...(linked ? { nativeKeyRef: linked.nativeKeyRef } : {}),
    ...(consoleKey ? { openCodeConsole: true } : {}),
    ...(Object.keys(modelsByHarness).length ? { modelsByHarness } : {}),
  }), [consoleKey, createId, draft, keepKey, linked, models, modelsByHarness]);
  // Its lists differ by agent, so a new agent or key needs a new one before the save.
  const listsByAgent = !linked && !consoleKey && LISTED_AGENTS.some(agent => harnesses.includes(agent)) && connectionSourceId(row) === "openrouter";
  const recheck = existing !== undefined && !unchanged && listsByAgent && canCheck;

  const edit = () => { setTouched(true); setError(undefined); };
  const patch = (next: Partial<EditorDraft>) => {
    const switching = next.format !== undefined || next.baseUrl !== undefined;
    setDraft(prev => switching
      ? { ...prev, ...next, key: "", headers: prev.headers.map(h => ({ ...h, value: "" })) }
      : { ...prev, ...next });
    // Models of a new draft belong to the address they were listed from. A saved key keeps its models.
    if (switching) {
      setModelInput("");
      if (!existing) setModels([]);
    }
    if (switching || next.key !== undefined || next.headers !== undefined) setTested(undefined);
    edit();
  };
  const pickProvider = (id: ConnectionProviderId) => {
    const next = connectionProvider(id);
    const saved = onlySource(sources, id);
    // Back and the same provider again: what was typed stays.
    if (next.id !== provider?.id) {
      setProvider(next);
      setDraft(prev => ({
        ...prev, name: next.id === "custom" ? "" : freshConnectionName(next.label, names),
        format: next.format, baseUrl: next.baseUrl, key: "", headers: [],
      }));
      setModels([]);
      setModelInput("");
      setNicknames(Object.create(null) as Record<string, string>);
      setTested(undefined);
      setTouched(false);
      if (id === "opencode-console" || provider?.id === "opencode-console") setHarnesses(startAgents(id, harness));
      // Nothing is linked by itself: the person confirms the agents and saves.
      setLinked(saved);
      if (saved) setHarnesses(prev => prev.filter(entry => entry !== LINKED_KEYS[saved.nativeKeyRef.provider].harness));
    }
    setError(undefined);
    setSection("connection");
  };

  /** Between the agent's saved key and a pasted one. */
  const chooseSource = (source: NativeKeySource | null) => {
    setLinked(source);
    setModels([]);
    setModelInput("");
    setTested(undefined);
    const own = source && LINKED_KEYS[source.nativeKeyRef.provider].harness;
    if (source) {
      setDraft(prev => ({ ...prev, ...nativeKeyEndpoint(source.nativeKeyRef.provider), key: "", headers: [] }));
      setHarnesses(prev => prev.filter(entry => entry !== own));
    }
    edit();
  };

  const sourceChoices = existing || !provider ? [] : sourcesOf(sources, provider.id);
  const missingSource = !existing && !!linked && !sourceChoices.some(source =>
    sameNativeKey(source.nativeKeyRef, linked.nativeKeyRef) && JSON.stringify(source.where) === JSON.stringify(linked.where));
  const connectionProblem = (): EditorError | null => {
    if (missingSource) return "The saved key changed. Choose a key again.";
    if (consoleKey && !keepKey && !draft.key.trim()) return { key: "Enter your OpenCode Console key." };
    if (!draft.name.trim()) return "Enter a key name.";
    if (!address) return "Enter the HTTPS base URL without credentials, query parameters or a request path. Localhost can use HTTP.";
    if (draft.headers.length > 16) return "Use up to 16 custom headers.";
    if (linked && where.mode === "only" && !where.machines.length) return "The saved key changed. Remove this link, then add it again.";
    if (where.mode === "only" && !where.machines.length) return local ? "Choose the computer that runs this server." : "Choose a computer that can use this key.";
    if (local && onCloud) return `Localhost is the computer that runs the server. Choose that computer and leave ${BRAND.CLOUD_NAME} out.`;
    const key = draft.key.trim();
    if (key && !/^[\x21-\x7e]+$/.test(key)) return "Check the key for spaces or invalid characters.";
    if (!key && !keepKey) {
      if (draft.format === "responses") return responsesKeyRequired;
      if (!local && !draft.headers.length) {
        return changed ? "Enter the key again for the new address or API format." : "Enter your API key.";
      }
    }
    const seen = new Set<string>();
    for (const header of draft.headers) {
      const name = header.name.trim().toLowerCase();
      if (!/^[a-z0-9_-]+$/.test(name) || seen.has(name)) return "Give each header a unique name.";
      if (!validApiHeader(name)) return `${BRAND.NAME} sets the ${header.name.trim()} header itself. Remove it to continue.`;
      if (/[^\x20-\x7e]/.test(header.value)) return "Use a single line of printable ASCII characters for each header value.";
      const saved = !changed && existing?.headerNames.some(entry => entry.toLowerCase() === name);
      if (!header.value.trim() && !saved) return "Enter a value for each new header.";
      seen.add(name);
    }
    return null;
  };
  const problem = (): { section: Section; message: EditorError } | null => {
    const connection = connectionProblem();
    if (connection) return { section: "connection", message: connection };
    if (!existing && !harnesses.length) return { section: "agents", message: "Turn on at least one agent." };
    // A legacy key is OpenCode's, and OpenCode takes every format: only a choice made here can fail.
    for (const entry of harnesses) {
      const { blocked } = harnessFit(row, entry);
      if (blocked) return { section: "agents", message: `Turn off ${HARNESS_LABELS[entry]}. ${blocked}` };
    }
    if (invalidId) return { section: "models", message: invalidId };
    if (!modelsToSave.length) return { section: "models", message: consoleKey ? "Choose at least one Zen or Go model." : azure ? "Enter at least one deployment name." : "Enter at least one model ID." };
    return null;
  };
  // Only a new key for every computer: a kept-separate computer must be known first, or the key goes too far.
  const waitsForComputers = !existing && !linked && !local && !machinesKnown;

  const testModel = models.includes(testChoice) ? testChoice : models[0];
  const testOptions = useMemo(() => canCheck && section === "models" ? connectionModelOptions(models, nicknames) : [],
    [canCheck, section, models, nicknames]);
  const ask = async (kind: "list" | "test" | "save") => {
    if (!ready || staleLink) return;
    if (request.current) {
      if (kind !== "save" || request.current.kind !== "list" || listsByAgent) return;
      request.current.controller.abort();
    }
    if (kind !== "save" && (!canCheck || !harnesses.length)) return;
    const controller = new AbortController();
    request.current = { controller, kind };
    const { signal } = controller;
    setBusy(kind);
    setError(undefined);
    try {
      const legacy = existing && existing.harnesses === undefined && sameHarnesses(harnesses, ["opencode"]);
      const details: ConnectionDraft = {
        id: existing ? draft.id : kind === "save" ? createId : undefined, name: draft.name.trim(), where,
        ...(legacy ? {} : { harnesses: [...harnesses] }),
        // The service resolves a reference, and takes it only with the provider's own address.
        ...(linked ? { ...nativeKeyEndpoint(linked.nativeKeyRef.provider), nativeKeyRef: linked.nativeKeyRef, key: "", headers: [] } : consoleKey ? {
          format: "chat", baseUrl: OPEN_CODE_CONSOLE_BASE_URL, key: draft.key.trim(), headers: [], openCodeConsole: true,
        } : {
          format: draft.format, baseUrl: draft.baseUrl.trim(), key: draft.key.trim(),
          headers: draft.headers.map(({ name, value }) => ({ name: name.trim(), value })),
        }),
      };
      if (kind === "list") {
        const answer = await actions.list(details, checker!.key, signal);
        if (signal.aborted) return;
        if (listsByAgent && LISTED_AGENTS.some(agent => harnesses.includes(agent) && !Array.isArray(answer.modelsByHarness?.[agent]))) {
          throw new ConnectionError("OpenRouter didn’t return a model list for each selected agent. Refresh the list.");
        }
        const available = [...new Set(answer.models.map(id => id.trim()).filter(Boolean))];
        setList({ of: listFor, models: available, ...(answer.modelsByHarness ? { modelsByHarness: answer.modelsByHarness } : {}) });
        if (!available.length) setError(listsByAgent
          ? "No models match these agents. Choose another agent or key."
          : "The provider listed no models. Enter a model ID.");
      } else if (kind === "test") {
        if (!testModel) return;
        setTested(undefined);
        await actions.test(details, checker!.key, testModel, signal);
        if (!signal.aborted) setTested(testModel);
      } else {
        const hints = !linked && !consoleKey && (existing?.modelsByHarness || known.length)
          ? Object.fromEntries(known.map(([agent, ids]) => [agent, modelsToSave.filter(id => ids.has(id))])) : undefined;
        const saved = await actions.save(details, modelsToSave, buildModelNicknames(modelsToSave, nicknames),
          tested && !consoleKey && modelsToSave.includes(tested) ? tested : undefined, existing ? existing.revision : "absent", hints);
        if (signal.aborted) return;
        onSaved?.(saved);
        onClose();
      }
    } catch (err) {
      if (!signal.aborted) setError(err instanceof ConnectionError ? err.message : {
        list: "Couldn’t load the models. Check the key and the base URL, or enter a model ID.",
        test: "The model didn’t reply. Check the API format, model ID and key.",
        save: "Couldn’t save this key. Your changes are still here.",
      }[kind]);
    } finally {
      if (request.current?.controller === controller) {
        request.current = null;
        if (!signal.aborted) setBusy(null);
      }
    }
  };

  const go = (next: Section) => {
    // A saved list by agent covers the saved models only, so choosing others needs the provider's own.
    const wanted = !existing || !unchanged || existing.modelsByHarness !== undefined;
    if (next === "models" && wanted && !fresh && harnesses.length && !connectionProblem() && canCheck && !azure) void ask("list");
    else setError(undefined);
    setSection(next);
  };
  const advance = () => {
    const found = problem();
    if (found?.section === section) return setError(found.message);
    go(section === "connection" && !consoleKey ? "agents" : "models");
  };
  const save = () => {
    const found = problem();
    if (found) {
      setSection(found.section);
      setError(found.message);
      return;
    }
    if (waitsForComputers) {
      setSection(consoleKey ? "connection" : "agents");
      setError(machinesError ? "Your computers didn’t load, so this key can’t be saved yet. Press Retry."
        : "Still checking which computers can use this key. Try again in a moment.");
      return;
    }
    if (recheck && !fresh) {
      setSection("models");
      void ask("list");
      return;
    }
    void ask("save");
  };
  const close = async () => {
    if (busy === "save") return;
    if (touched && !await confirmDialog({
      title: existing ? "Discard your changes?" : "Discard this key?",
      message: "What you entered here is not saved.",
      confirmLabel: "Discard",
      destructive: true,
    })) return;
    onClose();
  };

  const waiting = busy === "save" || busy === "test";
  const readNotice = readError && <div className="apc-error apc-line" role="alert">{readError}
    <button type="button" className="kit-btn" data-size="sm" onClick={retryRead}>Retry</button>
  </div>;

  if (removing && existing && actions.remove) {
    const remove = actions.remove;
    return <Dialog open title={linked ? "Remove this link?" : "Remove this key?"} tone="error"
      description={linked ? `The other agents can’t use it any more. ${LINKED_KEYS[linked.nativeKeyRef.provider].owner} keeps its key.`
        : `No agent can use it any more, on any computer. The key itself stays active at ${provider && provider.kind === "hosted" ? provider.label : "its provider"}.`}
      dismissible={!waiting} onOpenChange={open => { if (!open) setRemoving(false); }}
      actions={[
        { label: "Cancel", variant: "secondary", disabled: waiting, onClick: () => setRemoving(false) },
        { label: waiting ? "Removing…" : linked ? "Remove link" : "Remove", variant: "solid", disabled: waiting || !ready, onClick: async () => {
          setBusy("save");
          try { await remove(existing); onRemoved?.(existing.id); onClose(); }
          catch (err) { setError(err instanceof ConnectionError ? err.message : "Couldn’t remove this key."); setBusy(null); }
        } },
      ]}>
      <strong data-ph-mask="">{existing.name}</strong>
      {readNotice}
      {error && <div role="alert" className="apc-error">{error}</div>}
    </Dialog>;
  }

  const modelTag = (id: string): string | null => {
    if (consoleKey) return consolePlanLabel(id);
    const without = known.filter(([, ids]) => !ids.has(id)).map(([agent]) => HARNESS_LABELS[agent]);
    return without.length ? `Not in ${without.join(" or ")}` : null;
  };
  const step = section === "connection" ? 1 : section === "agents" || consoleKey ? 2 : 3;
  const host = existing && !privateMode ? connectionHost(existing.baseUrl) : undefined;
  const title = existing ? "API key settings"
    : !provider || section === "provider" ? "Add an API key"
      : provider.id === "custom" ? "Add a custom endpoint"
        : consoleKey ? "Connect OpenCode"
        : provider.kind === "local" ? `Connect ${provider.label}` : `Add ${/^[AEIOUx]/.test(provider.label) ? "an" : "a"} ${provider.label} key`;
  const description = section === "provider" || existing ? undefined
    : consoleKey && section === "connection"
      ? <span style={{ display: "block", textWrap: "balance" }}>One key for Go (subscription) and Zen (pay as you go).</span>
    : consoleKey && section === "models" ? "Choose models for this key."
    : section === "models" ? linked && !choices.length ? "Enter model IDs for this key." : undefined
      : section === "agents" ? "Choose agents for this key."
        : undefined;
  const dialogActions: DialogProps["actions"] = section === "provider"
    ? []
    : existing || section === "models" ? [
      existing
        ? { label: "Cancel", variant: "secondary", disabled: busy === "save", onClick: () => void close() }
        : { label: "Back", variant: "secondary", disabled: waiting, onClick: () => go(consoleKey ? "connection" : "agents") },
      { label: busy === "save" ? "Saving…" : existing ? "Save" : "Save key", variant: "solid", disabled: !ready || staleLink || waiting || (listsByAgent && busy === "list"), onClick: save },
    ] : [
      { label: "Back", variant: "secondary", disabled: waiting, onClick: () => go(section === "agents" ? "connection" : "provider") },
      { label: "Continue", variant: "solid", disabled: waiting, onClick: advance },
    ];

  const native = !existing && provider ? NATIVE_KEY_OF[provider.id] : undefined;
  const nativeSaved = native ? nativeKeys?.has(native.provider) === true : false;
  const hosted = provider?.kind === "hosted";
  const testedName = tested && testOptions.find(option => option.value === tested)?.label;

  const formatField = <label>API format
    <SettingsSelect<ApiFormat> value={draft.format} style={connectionSelectStyle}
      options={Object.entries(API_FORMATS).map(([id, option]) => ({ value: id as ApiFormat, label: option.label }))}
      onChange={id => {
        // An example address follows the format. One the person typed stays.
        const usingExample = !draft.baseUrl || draft.baseUrl === API_FORMATS[draft.format].example;
        const url = API_FORMATS[id].example;
        patch({ format: id, ...(usingExample && !hosted ? { baseUrl: /example\.com|your-resource/.test(url) ? "" : url } : {}) });
      }} />
  </label>;
  const addressField = <label>Base URL
    <input className="kit-input apc-code" maxLength={1024} value={draft.baseUrl} type="url" autoComplete="off" spellCheck={false}
      placeholder={API_FORMATS[draft.format].example} onChange={e => patch({ baseUrl: e.target.value })} />
  </label>;
  const savedTail = privateMode ? null : maskedKeyTail(existing?.keyTail);
  const keyField = <div className="apc-key-field">
    <span className="apc-label-line">
      <label htmlFor={keyId}>{local && draft.format !== "responses" ? "API key (optional)" : "API key"}</label>
      {provider?.keyUrl && <button type="button" className="apc-link" onClick={e => { e.preventDefault(); void openExternalUrl(provider.keyUrl!); }}>
        Get a key <ArrowSquareOut aria-hidden />
      </button>}
    </span>
    <input id={keyId} ref={keyRef} className="kit-input apc-code" maxLength={8192} value={draft.key} type="password" autoComplete="new-password" spellCheck={false}
      aria-invalid={keyError ? true : undefined} aria-describedby={keyError ? `${keyId}-error` : undefined}
      placeholder={keepKey ? savedTail ? `Leave blank to keep ${savedTail}` : "Leave blank to keep saved key" : "Paste your key"}
      onChange={e => patch({ key: e.target.value })} />
    {keyError ? <small id={`${keyId}-error`} className="apc-key-error" role="alert">{keyError.key}</small>
      : changed && <small>The address or format changed. Enter the key again.</small>}
  </div>;
  const headerFields = <div className="apc-header-list">
    <strong>Custom headers</strong>
    {draft.headers.map(({ row: id, name, value }, i) => <div key={id} className="apc-line">
      <input className="kit-input" aria-label="Header name" maxLength={100} placeholder="Header name" value={name}
        onChange={e => patch({ headers: draft.headers.map((h, j) => j === i ? { ...h, name: e.target.value } : h) })} />
      <input className="kit-input" type="password" autoComplete="new-password" aria-label="Header value" maxLength={4096}
        placeholder={!changed && existing?.headerNames.includes(name) ? "Keep saved value" : "Value"} value={value}
        onChange={e => patch({ headers: draft.headers.map((h, j) => j === i ? { ...h, value: e.target.value } : h) })} />
      <button type="button" className="kit-btn kit-btn-ghost" aria-label="Remove header" onClick={() => patch({ headers: draft.headers.filter((_, j) => j !== i) })}><X /></button>
    </div>)}
    <button type="button" className="kit-btn" data-size="sm" disabled={draft.headers.length >= 16}
      onClick={() => patch({ headers: [...draft.headers, { row: nextHeader.current++, name: "", value: "" }] })}><Plus /> Add header</button>
    {draft.headers.length > 0 && <small>Only OpenCode can send custom headers.</small>}
  </div>;
  const showLocal = provider?.kind === "local";
  const advancedOpen = draft.headers.length > 0 || (hosted && (draft.baseUrl !== provider.baseUrl || draft.format !== provider.format));

  return (
    <Dialog open onOpenChange={open => { if (!open) void close(); }}
      icon={provider && section !== "provider" ? <ConnectionMark mark={provider.mark} name={draft.name || provider.label} size={20} /> : undefined}
      tone="accent" width={544} placement="top" description={description}
      title={provider && section !== "provider" && !description ? <span className="apc-icon-title">{title}</span> : title}
      titleContent={existing ? <span className={description ? "apc-title" : "apc-title apc-icon-title"}>
        <strong title={existing.name}>{existing.name}</strong>
        {host && <small title={host}>{host}</small>}
      </span> : undefined}
      initialFocusRef={section === "connection" ? firstRef : undefined} focusKey={section}
      dismissible={busy !== "save"} closeOnScrimClick={false}
      onEscapeKeyDown={event => {
        // Escape in a nickname leaves that field, not the dialog.
        if (event.target instanceof Element && event.target.closest(".apc-option-nick")) event.preventDefault();
      }}
      footerStart={existing && actions.remove && !staleLink
        ? <button type="button" className="kit-btn kit-btn-ghost apc-remove" data-tone="crit" disabled={waiting || !ready} onClick={() => { setError(undefined); setRemoving(true); }}>{linked ? "Remove link" : "Remove key"}</button>
        : !existing && section !== "provider" ? <span className="apc-step">Step {step} of {consoleKey ? 2 : 3}</span> : null}
      actions={dialogActions}>
      <div className="apc-fields" data-ph-mask="" ref={fields => {
        firstRef.current = fields?.querySelector<HTMLElement>("select, input") ?? null;
      }}>
        {existing && <div className="kit-seg apc-tabs" data-case="sentence" role="group" aria-label="Key settings">
          {EDIT_SECTIONS.map(([id, label]) => consoleKey && id === "agents" ? null : <button key={id} type="button" aria-pressed={section === id} disabled={waiting}
            onClick={() => go(id)}>{label}</button>)}
        </div>}
        {readNotice}
        {staleLink && linked && <div className="apc-info apc-line" role="status">
          <span>{linkedKeyLabel(linked.nativeKeyRef)} changed. Remove this link and add it again.</span>
          <button type="button" className="kit-btn" data-size="sm" data-tone="crit" disabled={waiting || !ready}
            onClick={() => { setError(undefined); setRemoving(true); }}>Remove link</button>
        </div>}
        {section === "provider" && <ProviderChoices onPick={pickProvider} harness={harness} />}

        {section === "connection" && <>
          {/* For a custom endpoint, changing the recipient clears any key already entered. */}
          {!hosted && provider?.kind === "address" && provider.id === "custom" && formatField}
          {!hosted && !linked && addressField}
          {(sourceChoices.length > 0 || missingSource) && <label>Key source
            <SettingsSelect style={connectionSelectStyle} value={missingSource ? "missing" : linked?.nativeKeyRef.revision ?? "new"}
              disabled={waiting || !ready}
              options={[...(missingSource ? [{ value: "missing", label: "Key changed. Choose again." }] : []),
                { value: "new", label: "Paste a new key" },
                ...sourceChoices.map(({ nativeKeyRef }) => ({ value: nativeKeyRef.revision, label: linkedKeyLabel(nativeKeyRef) }))]}
              onChange={value => {
                const source = sourceChoices.find(entry => entry.nativeKeyRef.revision === value);
                if (value === "new") chooseSource(null);
                else if (source) chooseSource(source);
              }} />
          </label>}
          {linked && existing && !staleLink && <p className="apc-info">Linked to {linkedKeyLabel(linked.nativeKeyRef)}. If you replace it, add a new link.</p>}
          {!showLocal && !linked && keyField}
          <label>Name
            <input className="kit-input not-focus:text-ellipsis" maxLength={100} value={draft.name} placeholder="For example, Work gateway" onChange={e => patch({ name: e.target.value })} />
          </label>
          {local && !restricted && <label>Computer that runs the server
            <SettingsSelect style={connectionSelectStyle} value={localKey} onChange={key => { setLocalComputer(key); edit(); }}
              options={[...(!localKey ? [{ value: "", label: "Choose a computer" }] : []),
                ...personal.map(m => ({ value: m.key, label: m.isThisMachine ? `${m.name} (this computer)` : m.name }))]} />
          </label>}
          {native && !sourceChoices.length && (nativeSaved || native.provider === "antigravity-gemini") && onNativeKey && <p className="apc-info">
            {nativeSaved ? `${native.agent} already has its own saved ${provider!.label} key. ` : `${native.agent} uses its own Gemini key. `}
            <button type="button" className="apc-link" onClick={() => onNativeKey(native.provider)}>
              {nativeSaved ? "Manage that key" : `Add a key for ${native.agent}`}
            </button>
          </p>}
          {!linked && !consoleKey && <details className="apc-advanced" open={advancedOpen || undefined}>
            <summary><CaretRight className="apc-caret" aria-hidden />Advanced</summary>
            {hosted && addressField}
            {provider?.id !== "custom" && formatField}
            {showLocal && keyField}
            {headerFields}
          </details>}
        </>}

        {section === "models" && <>
          {consoleKey ? !catalog.loading && !choices.length ? <div className="apc-line apc-load" role="status">
              <span>{catalog.error ? "Couldn’t load the Zen and Go models." : "No Zen or Go models are listed."}</span>
              <button type="button" className="kit-btn" data-size="sm" onClick={catalog.retry}>Retry</button>
            </div> : <small>{catalog.loading && !choices.length ? "Loading the Zen and Go models…"
              : "Zen bills per use. Go requires a Go plan."}</small>
            : linked ? null
            : !harnesses.length ? <div className="apc-line apc-load">
              <span>No agents selected</span>
              <button type="button" className="kit-btn" data-size="sm" onClick={() => go("agents")}>Choose agents</button>
            </div>
            : !checker ? <p className="apc-info">Only the computer that runs this server can list or test its models. Enter the model IDs here.</p>
            : localNeedsCredentials ? <p className="apc-info">To list or test models here, enter the saved key and header values again. You can also save without a test.</p>
              : !azure && <div className="apc-line apc-load">
                <span>{busy === "list" ? "Loading models…" : recheck && !fresh ? "The key or its agents changed. Load the models again." : listed.length ? `${listed.length} available` : local ? "Listed by the server on this computer." : "Listed by your provider."}</span>
                <button type="button" className="kit-btn" data-size="sm" disabled={!ready || busy !== null} onClick={() => {
                  const found = connectionProblem();
                  if (found) { setSection("connection"); setError(found); }
                  else void ask("list");
                }}>{listed.length ? "Refresh" : "Load models"}</button>
              </div>}
          <ConnectionModels models={models} listed={choices} nicknames={nicknames} idLabel={azure ? "deployment name" : "model ID"} disabled={waiting}
            catalogOnly={consoleKey} names={consoleKey ? consoleNames : undefined} example={example} input={modelInput}
            tag={modelTag}
            onInput={value => { setModelInput(value); edit(); }}
            onAdd={() => {
              if (invalidId) return setError(invalidId);
              if (!typed.length) return;
              setModels(modelsToSave);
              setModelInput("");
              edit();
            }}
            onNickname={(model, value) => { setNicknames(prev => withNickname(prev, model, value)); edit(); }}
            onModels={next => {
              setModels(next);
              if (tested && !next.includes(tested)) setTested(undefined);
              edit();
            }} />
          {canCheck && harnesses.length > 0 && models.length > 0 && <div className="apc-test">
            <div className="apc-line">
              <label>Test a model
                <SettingsSelect style={connectionSelectStyle} value={testModel ?? ""} disabled={waiting}
                  options={testOptions}
                  onChange={id => { setTestChoice(id); setError(undefined); }} />
              </label>
              <button type="button" className="kit-btn" disabled={!ready || busy !== null} onClick={() => {
                const found = connectionProblem();
                if (found) { setSection("connection"); setError(found); } else void ask("test");
              }}>{busy === "test" ? "Testing…" : tested === testModel ? "Test again" : "Test"}</button>
            </div>
            {tested === testModel && testedName
              ? <span role="status" className="apc-ok"><CheckCircle weight="fill" aria-hidden /> {testedName} replied</span>
              : <small>Your provider may charge for this test.</small>}
          </div>}
        </>}

        {section === "agents" && <ConnectionAgents row={row} selected={harnesses} disabled={waiting} onChange={next => { setHarnesses(next); edit(); }} />}
        {(section === "agents" || (consoleKey && section === "connection")) && (
          <div className="apc-access">
            <div>
              <strong>Computers</strong>
              <small>{linked ? keyWhereLabel(where, machines)
                : restricted ? onCloud ? `Includes ${BRAND.CLOUD_NAME}.` : `${BRAND.CLOUD_NAME} can’t use this key.`
                : local ? "Only the computer that runs the server."
                  : waitsForComputers ? machinesError ?? "Checking your computers…"
                  : where.mode === "only" ? "Only this computer, because it is kept separate."
                    : `All your computers and ${BRAND.CLOUD_NAME}.`}</small>
            </div>
            {waitsForComputers && machinesError && onRetryMachines && <button type="button" className="kit-btn" data-size="sm"
              onClick={() => { setError(undefined); onRetryMachines(); }}>Retry</button>}
            {restricted && <WhereScopePicker inDialog value={draft.where} machines={machines} onChange={next => patch({ where: next })} />}
          </div>
        )}

        {error && <div role="alert" className="apc-error">{error}</div>}
      </div>
    </Dialog>
  );
}
