import { useEffect, useMemo, useRef, useState } from "react";
import { CheckCircle, Key, MagnifyingGlass, PencilSimple, Plus, X } from "@phosphor-icons/react";
import { BRAND } from "../../../../../shared/brand";
import { DAEX_CLOUD_WHERE_KEY, whereAllowsMachine } from "../../../../../shared/whereScope";
import { useStreamerMode } from "../../../../lib/streamerMode";
import { Dialog } from "../../../ui/dialog";
import { WhereScopePicker } from "../../integrations/WhereScopePicker";
import { apiBase, isLoopback, responsesKeyRequired, validApiHeader, validConnectionModel } from "../../../../../shared/apiConnections";
import {
  API_FORMATS,
  ConnectionError,
  MODEL_NICKNAME_MAX,
  buildModelNicknames,
  formatModelWithNickname,
  getModelNickname,
  sanitizeModelNickname,
  type ApiConnection,
  type ApiFormat,
  type ConnectionActions,
  type ConnectionComputer,
  type ConnectionDraft,
} from "./apiConnection";
import "./apiConnections.css";

type Props = {
  existing?: ApiConnection;
  machines: readonly ConnectionComputer[];
  actions: ConnectionActions;
  onClose: () => void;
};

type EditorDraft = Omit<ConnectionDraft, "headers"> & {
  headers: { row: number; name: string; value: string }[];
};

function startingDraft(existing: ApiConnection | undefined, machines: readonly ConnectionComputer[]): EditorDraft {
  const here = machines.find(m => m.isThisMachine) ?? machines.find(m => m.key === DAEX_CLOUD_WHERE_KEY);
  return {
    id: existing?.id,
    name: existing?.name ?? "",
    format: existing?.format ?? "chat",
    baseUrl: existing?.baseUrl ?? "",
    where: existing?.where ?? { mode: "only", machines: here ? [here.key] : [] },
    key: "",
    headers: existing?.headerNames.map((name, row) => ({ row, name, value: "" })) ?? [],
  };
}

function startingModelNicknames(existing: ApiConnection | undefined): Record<string, string> {
  const map = Object.create(null) as Record<string, string>;
  if (!existing?.modelNicknames) return map;
  return Object.assign(map, buildModelNicknames(existing.models, existing.modelNicknames));
}

function withNicknameEntry(
  prev: Readonly<Record<string, string>>,
  modelId: string,
  rawValue: string,
): Record<string, string> {
  const next = Object.assign(Object.create(null) as Record<string, string>, prev);
  const cleaned = sanitizeModelNickname(rawValue);
  if (cleaned) next[modelId] = cleaned;
  else delete next[modelId];
  return next;
}

export function ApiConnectionDialog({ existing, machines, actions, onClose }: Props) {
  const privateMode = useStreamerMode();
  const [draft, setDraft] = useState(() => startingDraft(existing, machines));
  const [createId] = useState(() => crypto.randomUUID());
  const [models, setModels] = useState(existing?.models ?? []);
  const [modelNicknames, setModelNicknames] = useState<Record<string, string>>(() => startingModelNicknames(existing));
  const [editingModel, setEditingModel] = useState<string | null>(null);
  const [editingDraft, setEditingDraft] = useState("");
  const [choosing, setChoosing] = useState(false);
  const [listed, setListed] = useState<string[]>([]);
  const [manual, setManual] = useState("");
  const [query, setQuery] = useState("");
  const [selectedQuery, setSelectedQuery] = useState("");
  const [removing, setRemoving] = useState(false);
  const [testChoice, setTestChoice] = useState(existing?.testedModel ?? "");
  const [selectedLimit, setSelectedLimit] = useState(12);
  const [tested, setTested] = useState(existing?.testedModel);
  const nextHeader = useRef(draft.headers.length);
  const [busy, setBusy] = useState<"list" | "test" | "save" | null>(null);
  const [error, setError] = useState<string>();
  const request = useRef<AbortController | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const manualRef = useRef<HTMLInputElement>(null);
  const nicknameInputRef = useRef<HTMLInputElement>(null);
  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    if (!editingModel) return;
    const input = nicknameInputRef.current;
    if (!input) return;
    input.scrollIntoView({ block: "nearest" });
    input.focus();
    input.select();
  }, [editingModel]);

  const format = API_FORMATS[draft.format];
  const address = apiBase(draft.baseUrl.trim());
  const local = address && isLoopback(address);
  const azure = draft.format.startsWith("azure-");
  const changed = existing && (draft.baseUrl.trim() !== existing.baseUrl || draft.format !== existing.format);
  const keepKey = Boolean(existing?.keyTail && !changed);
  const onCloud = whereAllowsMachine(draft.where, null, true);
  const targets = machines.filter(m => whereAllowsMachine(draft.where, m.key, m.key === DAEX_CLOUD_WHERE_KEY, m.keptSeparate));
  const computer = local
    ? targets.find(m => m.isThisMachine && m.canCheck)
    : { key: "account", name: BRAND.NAME };
  // The account service retains existing secrets on save, but a loopback
  // request never goes through the account service or retrieves stored values.
  const localNeedsCredentials = local && computer &&
    ((keepKey && !draft.key.trim()) || draft.headers.some(h => !h.value.trim()));
  const patch = (next: Partial<EditorDraft>) => {
    const switching = next.format !== undefined || next.baseUrl !== undefined;
    const credentialsChanged = switching || next.key !== undefined || next.headers !== undefined;
    setDraft(prev => switching ? {
      ...prev, ...next, key: "", headers: prev.headers.map(h => ({ ...h, value: "" })),
    } : { ...prev, ...next });
    if (switching) {
      setModels([]);
      setModelNicknames(Object.create(null) as Record<string, string>);
      setEditingModel(null);
      setEditingDraft("");
      setSelectedQuery("");
      setManual("");
      setTestChoice("");
      setSelectedLimit(12);
    }
    if (credentialsChanged) {
      setListed([]);
      setTested(undefined);
      setQuery("");
    }
    setError(undefined);
  };
  const selected = useMemo(() => new Set(models), [models]);
  const testModel = selected.has(testChoice) ? testChoice : models[0];
  const startModels = () => {
    if (!draft.name.trim()) return setError("Give the connection a name for the model picker.");
    if (!address) return setError("Enter the HTTPS base URL without credentials, query parameters or a request path. Localhost can use HTTP.");
    if (draft.headers.length > 16) return setError("Use up to 16 custom headers.");
    if (targets.length === 0) return setError("Choose a computer that can use this connection.");
    if (local && onCloud) return setError("Localhost refers to the computer running the model server. Choose that computer and leave Cloud out.");
    if (!draft.key.trim() && !keepKey && draft.format === "responses") return setError(responsesKeyRequired);
    if (draft.key.trim() && !/^[\x21-\x7e]+$/.test(draft.key.trim())) return setError("Check the key for spaces or invalid characters.");
    if (!draft.key.trim() && !keepKey && !local && !draft.headers.length) {
      return setError(changed ? "Re-enter the key for the new address or API format." : "Enter your API key or add an authentication header.");
    }
    const names = new Set<string>();
    for (const header of draft.headers) {
      const name = header.name.trim().toLowerCase();
      if (!/^[a-z0-9_-]+$/.test(name) || names.has(name)) return setError("Give each header a unique name.");
      if (!validApiHeader(name)) return setError("This header is managed by the connection. Remove it to continue.");
      if (/[^\x20-\x7e]/.test(header.value)) return setError("Use a single line of printable ASCII characters for each header value.");
      if (!header.value.trim() && (changed || !existing?.headerNames.includes(header.name))) return setError("Enter a value for each new header.");
      names.add(name);
    }
    setError(undefined);
    setChoosing(true);
  };
  const ask = async (kind: "list" | "test" | "save") => {
    if (request.current || (kind !== "save" && !computer)) return;
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    setBusy(kind);
    setError(undefined);
    try {
      const details: ConnectionDraft = {
        ...draft, name: draft.name.trim(), baseUrl: draft.baseUrl.trim(), key: draft.key.trim(),
        headers: draft.headers.map(({ name, value }) => ({ name: name.trim(), value })),
      };
      if (kind === "list") {
        const ids = await actions.list(details, computer!.key, signal);
        if (signal.aborted) return;
        const available = [...new Set(ids.map(id => id.trim()).filter(Boolean))];
        setListed(available);
        setQuery("");
        if (!available.length) setError("No models were listed. You can enter a model ID below.");
      } else if (kind === "test") {
        setTested(undefined);
        await actions.test(details, computer!.key, testModel, signal);
        if (!signal.aborted) setTested(testModel);
      } else {
        const effectiveNicknames = editingModel
          ? withNicknameEntry(modelNicknames, editingModel, editingDraft)
          : modelNicknames;
        const savedNicknames = buildModelNicknames(models, effectiveNicknames);
        await actions.save(
          existing ? details : { ...details, id: createId },
          models,
          savedNicknames,
          tested,
          existing ? existing.revision : "absent",
        );
        if (!signal.aborted) onClose();
      }
    } catch (err) {
      if (!signal.aborted) setError(err instanceof ConnectionError ? err.message : {
        list: "Couldn’t load models. Check the base URL and key or enter a model ID below.",
        test: "The model didn’t reply. Check the API format, model ID and key.",
        save: "Couldn’t save this connection. Your changes are still here.",
      }[kind]);
    } finally {
      request.current = null;
      if (!signal.aborted) setBusy(null);
    }
  };
  const commitEditingNickname = () => {
    if (!editingModel) return;
    const targetId = editingModel;
    const draftValue = editingDraft;
    setModelNicknames(prev => withNicknameEntry(prev, targetId, draftValue));
    setEditingModel(null);
    setEditingDraft("");
  };
  const startEditingNickname = (id: string) => {
    if (editingModel === id) return;
    if (editingModel) {
      const prevId = editingModel;
      const prevDraft = editingDraft;
      setModelNicknames(prev => withNicknameEntry(prev, prevId, prevDraft));
    }
    setEditingModel(id);
    setEditingDraft(getModelNickname(modelNicknames, id) ?? "");
  };
  const cancelEditingNickname = () => {
    setEditingModel(null);
    setEditingDraft("");
  };
  const clearEditingNickname = (id: string) => {
    setModelNicknames(prev => withNicknameEntry(prev, id, ""));
    setEditingModel(null);
    setEditingDraft("");
  };
  const changeModels = (next: string[]) => {
    setModels(next);
    if (tested && !next.includes(tested)) setTested(undefined);
    if (editingModel && !next.includes(editingModel)) {
      setEditingModel(null);
      setEditingDraft("");
    }
    setError(undefined);
  };
  const addManual = () => {
    const ids = manual.split(",").map(id => id.trim()).filter(Boolean);
    if (!ids.length || !ids.every(validConnectionModel)) return setError("Enter a valid model ID or deployment name.");
    const next = [...new Set([...models, ...ids])];
    changeModels(next);
    if (next.length > selectedLimit && next.length <= 24) setSelectedLimit(next.length);
    setManual("");
  };
  const catalog = useMemo(() => listed.map(id => ({ id, lookup: id.toLowerCase() })), [listed]);
  const needle = query.trim().toLowerCase();
  const filtered = useMemo(() => {
    if (!needle) return catalog;
    return catalog.filter(item => {
      if (item.lookup.includes(needle)) return true;
      const nickname = getModelNickname(modelNicknames, item.id);
      return nickname ? nickname.toLowerCase().includes(needle) : false;
    });
  }, [catalog, needle, modelNicknames]);
  const visible = useMemo(() => filtered.slice(0, 100), [filtered]);
  const selectedNeedle = selectedQuery.trim().toLowerCase();
  const selectedFiltered = useMemo(() => {
    if (!selectedNeedle) return models;
    return models.filter(id => {
      if (id === editingModel) return true;
      if (id.toLowerCase().includes(selectedNeedle)) return true;
      const nickname = getModelNickname(modelNicknames, id);
      return nickname ? nickname.toLowerCase().includes(selectedNeedle) : false;
    });
  }, [models, selectedNeedle, modelNicknames, editingModel]);
  const selectedVisible = useMemo(() => {
    const slice = selectedFiltered.slice(0, selectedLimit);
    if (editingModel && selected.has(editingModel) && !slice.includes(editingModel)) {
      return [editingModel, ...slice];
    }
    return slice;
  }, [selectedFiltered, selectedLimit, editingModel, selected]);
  const hiddenSelectedCount = Math.max(0, selectedFiltered.length - selectedVisible.length);
  const testOptions = useMemo(() => models.map(id => (
    <option key={id} value={id}>{formatModelWithNickname(id, getModelNickname(modelNicknames, id))}</option>
  )), [models, modelNicknames]);
  const testedLabel = tested ? formatModelWithNickname(tested, getModelNickname(modelNicknames, tested)) : undefined;
  const manualLabel = azure ? "Deployment name" : "Model ID";
  const waiting = Boolean(busy);
  if (removing && existing && actions.remove) {
    const remove = actions.remove;
    return <Dialog open title="Remove this connection?" tone="error"
      description="New chats on every computer will lose access. The provider key itself will stay active."
      dismissible={!waiting} onOpenChange={open => { if (!open) setRemoving(false); }}
      actions={[
        { label: "Cancel", variant: "secondary", disabled: waiting, onClick: () => setRemoving(false) },
        { label: waiting ? "Removing…" : "Remove", variant: "solid", disabled: waiting, onClick: async () => {
          setBusy("save");
          try { await remove(existing); onClose(); }
          catch (err) { setError(err instanceof ConnectionError ? err.message : "Couldn’t remove this connection."); setBusy(null); }
        } },
      ]}>
      <strong data-ph-mask="">{existing.name}</strong>
      {error && <div role="alert" className="apc-error">{error}</div>}
    </Dialog>;
  }
  return (
    <Dialog open onOpenChange={open => { if (!open) onClose(); }}
      icon={<Key weight="duotone" size={20} />} tone="accent" width={544}
      title={choosing ? "Choose models" : existing ? "Edit API connection" : "Connect API provider"}
      description={choosing ? draft.name + "  ·  " + address?.host : "Use your own endpoint and key with OpenCode."}
      initialFocusRef={choosing ? manualRef : nameRef} focusKey={choosing ? "models" : "connection"}
      dismissible={busy !== "save"} closeOnScrimClick={false}
      onEscapeKeyDown={editingModel ? event => {
        event.preventDefault();
        cancelEditingNickname();
      } : undefined}
      footerStart={!choosing && existing && actions.remove
        ? <button type="button" className="kit-btn kit-btn-ghost" data-tone="crit" onClick={() => { setError(undefined); setRemoving(true); }}>Remove</button>
        : <span className="apc-step">Step {choosing ? 2 : 1} of 2</span>}
      actions={choosing ? [
        { label: "Back", variant: "secondary", disabled: waiting, onClick: () => { commitEditingNickname(); setChoosing(false); setError(undefined); } },
        { label: busy === "save" ? "Saving…" : "Save connection", variant: "solid", disabled: waiting || !models.length || !!manual.trim(), onClick: () => void ask("save") },
      ] : [
        { label: "Cancel", variant: "secondary", onClick: onClose },
        { label: "Choose models", variant: "solid", onClick: startModels },
      ]}>
      <div className="apc-fields" data-ph-mask="">
        {!choosing ? <>
          <label>Connection name
            <input ref={nameRef} className="kit-input" maxLength={100} value={draft.name} placeholder="e.g. My gateway" onChange={e => patch({ name: e.target.value })} />
          </label>
          <label>API format
            <select className="kit-input" value={draft.format} onChange={e => {
              const formatId = e.target.value as ApiFormat;
              const useExample = !draft.baseUrl || draft.baseUrl === format.example;
              const url = API_FORMATS[formatId].example;
              patch({ format: formatId, ...(useExample ? { baseUrl: url.includes("example.com") || url.includes("your-resource") ? "" : url } : {}) });
            }}>
              {Object.entries(API_FORMATS).map(([id, option]) => <option key={id} value={id}>{option.label}</option>)}
            </select>
          </label>
          <label>Base URL
            <input className="kit-input apc-code" maxLength={1024} value={draft.baseUrl} type="url" autoComplete="off" spellCheck={false} placeholder={format.example}
              onChange={e => patch({ baseUrl: e.target.value })} />
            {local ? <small>Choose the computer running this server.</small> : null}
          </label>
          <label>{local && draft.format !== "responses" ? "API key (optional)" : "API key"}
            <input className="kit-input apc-code" maxLength={8192} value={draft.key} type="password" autoComplete="new-password" spellCheck={false}
              placeholder={keepKey ? "Leave blank to keep the key" + (privateMode ? "" : " ending in " + existing?.keyTail) : "Paste your API key"} onChange={e => patch({ key: e.target.value })} />
            <small>{changed ? "Re-enter credentials when changing the address or format." : "Stored in your encrypted account vault."}</small>
          </label>
          <details className="apc-headers" open={draft.headers.length > 0 || undefined}>
            <summary>Custom headers{draft.headers.length ? " (" + draft.headers.length + ")" : ""}</summary>
            {draft.headers.map(({ row, name, value }, i) => <div key={row} className="apc-line">
              <input className="kit-input" aria-label="Header name" maxLength={100} placeholder="Header name" value={name} onChange={e => patch({ headers: draft.headers.map((h, j) => j === i ? { ...h, name: e.target.value } : h) })} />
              <input className="kit-input" type="password" autoComplete="new-password" aria-label="Header value" maxLength={4096} placeholder={!changed && existing?.headerNames.includes(name) ? "Keep saved value" : "Value"} value={value} onChange={e => patch({ headers: draft.headers.map((h, j) => j === i ? { ...h, value: e.target.value } : h) })} />
              <button type="button" className="kit-btn kit-btn-ghost" aria-label="Remove header" onClick={() => patch({ headers: draft.headers.filter((_, j) => j !== i) })}><X /></button>
            </div>)}
            <button type="button" className="kit-btn" disabled={draft.headers.length >= 16} onClick={() => patch({ headers: [...draft.headers, { row: nextHeader.current++, name: "", value: "" }] })}><Plus /> Add header</button>
          </details>
          <div className="apc-access">
            <div><strong>Computers with access</strong>
              <small>{onCloud ? "Includes all current and future " + BRAND.CLOUD_NAME + " computers." : BRAND.CLOUD_NAME + " won’t have access."}</small>
            </div>
            <WhereScopePicker inDialog value={draft.where} machines={machines} onChange={where => patch({ where })} />
          </div>
        </> : <>
          {localNeedsCredentials ? <p className="apc-info">Go back and re-enter the saved credentials to test on this computer. You can also save without testing.</p> : computer ? <div className="apc-access apc-probe">
            <div><strong>{local ? "Check on " + computer.name : "Check connection"}</strong>
              <small>{local ? "Requests stay on this computer." : BRAND.NAME + " checks the endpoint without starting a Cloud computer."}</small>
            </div>
            {!azure && <button type="button" className="kit-btn" disabled={waiting} onClick={() => void ask("list")}>{busy === "list" ? "Loading…" : listed.length ? "Refresh list" : "Load models"}</button>}
          </div> : <p className="apc-info">Enter model IDs here. Test this local server from the computer running it.</p>}
          {listed.length > 0 && <div className="apc-results">
            <div className="apc-line"><strong>Available models</strong><span>{models.length} selected</span></div>
            {listed.length > 6 && <label className="apc-search"><MagnifyingGlass /><input className="kit-input" placeholder="Search models" aria-label="Search models" value={query} onChange={e => setQuery(e.target.value)} /></label>}
            <div className="apc-options">
              {visible.map(({ id }) => {
                const isSelected = selected.has(id);
                const nickname = isSelected ? getModelNickname(modelNicknames, id) : undefined;
                const displayNickname = nickname && nickname !== id ? nickname : undefined;
                return <div key={id} className="apc-option">
                  <label>
                    <input type="checkbox" disabled={waiting} checked={isSelected}
                      onChange={e => changeModels(e.target.checked ? [...models, id] : models.filter(m => m !== id))} />
                    <span className="apc-code">{id}</span>
                  </label>
                  {isSelected && (
                    <button
                      type="button"
                      className="apc-option-nick"
                      data-named={displayNickname ? "" : undefined}
                      disabled={waiting}
                      aria-label={(displayNickname ? "Edit nickname for " : "Add nickname for ") + id}
                      onClick={() => startEditingNickname(id)}
                    >
                      <PencilSimple size={13} />
                      <span>{displayNickname ?? "Nickname"}</span>
                    </button>
                  )}
                </div>;
              })}
              {filtered.length > 100 && <small>Search to narrow the list of {filtered.length} models.</small>}
              {!filtered.length && <small>No matches. You can add a model below.</small>}
            </div>
          </div>}
          <div className="apc-line">
            <label>{manualLabel}
              <input className="kit-input apc-code" placeholder={azure ? "Your Azure deployment name" : "Enter a model ID manually"} value={manual}
                ref={manualRef} disabled={waiting} onChange={e => setManual(e.target.value)}
                onKeyDown={e => { if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); addManual(); } }} />
            </label>
            <button type="button" className="kit-btn" disabled={waiting || !manual.trim()} onClick={addManual}><Plus /> Add</button>
          </div>
          {models.length > 0 && <div className="apc-selected" aria-label="Selected models">
            <div className="apc-selected-head">
              <strong>Selected models ({models.length})</strong>
              <small>Optional nicknames appear in the model picker.</small>
            </div>
            {models.length > 10 && <label className="apc-search">
              <MagnifyingGlass />
              <input
                className="kit-input"
                placeholder="Filter selected models"
                aria-label="Filter selected models"
                value={selectedQuery}
                onChange={e => setSelectedQuery(e.target.value)}
              />
            </label>}
            <div className="apc-selected-list">
              {selectedVisible.map(id => {
                const isEditing = editingModel === id;
                const savedNickname = getModelNickname(modelNicknames, id);
                const displayNickname = savedNickname && savedNickname !== id ? savedNickname : undefined;
                if (isEditing) {
                  return <div key={id} className="apc-selected-row apc-selected-editor">
                    <div className="apc-selected-editor-top">
                      <span className="apc-model-id apc-code">{id}</span>
                      {editingDraft.length >= 60 && (
                        <small className="apc-nick-count">{editingDraft.length}/{MODEL_NICKNAME_MAX}</small>
                      )}
                    </div>
                    <div className="apc-nick-controls">
                      <input
                        ref={nicknameInputRef}
                        type="text"
                        className="kit-input"
                        maxLength={MODEL_NICKNAME_MAX}
                        disabled={waiting}
                        placeholder="Nickname (optional)"
                        aria-label={"Nickname for " + id}
                        value={editingDraft}
                        onChange={e => setEditingDraft(e.target.value)}
                        onKeyDown={e => {
                          if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                            e.preventDefault();
                            commitEditingNickname();
                          } else if (e.key === "Escape") {
                            e.preventDefault();
                            e.stopPropagation();
                            cancelEditingNickname();
                          }
                        }}
                      />
                      {(editingDraft.length > 0 || Boolean(savedNickname)) && (
                        <button type="button" className="kit-btn kit-btn-ghost" disabled={waiting} onClick={() => clearEditingNickname(id)}>
                          Clear
                        </button>
                      )}
                      <button type="button" className="kit-btn" disabled={waiting} onClick={commitEditingNickname}>
                        Done
                      </button>
                    </div>
                  </div>;
                }
                return <div key={id} className="apc-selected-row">
                  <div className="apc-selected-meta">
                    {displayNickname ? <>
                      <span className="apc-selected-name">{displayNickname}</span>
                      <span className="apc-model-id apc-code">{id}</span>
                    </> : (
                      <span className="apc-selected-id apc-code">{id}</span>
                    )}
                  </div>
                  <div className="apc-selected-actions">
                    <button
                      type="button"
                      className="kit-btn kit-btn-ghost apc-nick-btn"
                      disabled={waiting}
                      aria-label={(displayNickname ? "Edit nickname for " : "Add nickname for ") + id}
                      onClick={() => startEditingNickname(id)}
                    >
                      <PencilSimple size={14} />
                      <span>{displayNickname ? "Edit" : "Nickname"}</span>
                    </button>
                    <button
                      type="button"
                      className="kit-btn kit-btn-ghost apc-remove-btn"
                      disabled={waiting}
                      aria-label={"Remove " + id}
                      onClick={() => changeModels(models.filter(m => m !== id))}
                    >
                      <X size={14} />
                    </button>
                  </div>
                </div>;
              })}
              {!selectedVisible.length && <small className="apc-selected-empty">No selected models match your filter.</small>}
            </div>
            {hiddenSelectedCount > 0 && (
              <button type="button" className="kit-btn kit-btn-ghost apc-selected-more" disabled={waiting} onClick={() => setSelectedLimit(limit => limit + 50)}>
                Show more ({hiddenSelectedCount} remaining)
              </button>
            )}
          </div>}
          {computer && !localNeedsCredentials && models.length > 0 && <div className="apc-test">
            <div className="apc-line">
              <label>Model to test
                <select className="kit-input" value={testModel} disabled={waiting} onChange={e => { setTestChoice(e.target.value); setError(undefined); }}>
                  {testOptions}
                </select>
              </label>
              <button type="button" className="kit-btn" disabled={waiting} onClick={() => void ask("test")}>{busy === "test" ? "Testing…" : tested === testModel ? "Test again" : "Test model"}</button>
            </div>
            <small>Sends a short prompt. Your provider may charge for it.</small>
            {tested === testModel && testedLabel && <strong role="status" className="apc-ok"><CheckCircle weight="fill" /> {testedLabel} replied</strong>}
          </div>}
        </>}
        {error && <div role="alert" className="apc-error">{error}</div>}
      </div>
    </Dialog>
  );
}
