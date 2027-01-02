/** Search filters the catalog. Only the separate model ID field adds IDs on Save. */
import { useEffect, useMemo, useRef, useState } from "react";
import { PencilSimple, Plus } from "@phosphor-icons/react";
import { decodeOpenCodeRegistryId } from "../../../../../shared/opencodeProviders";
import { ConnectionSearch } from "./ConnectionSearch";
import { MODEL_NICKNAME_MAX, getModelNickname } from "./apiConnection";
import { looksLikeChatModel, modelLabel } from "./connectionProviders";

const PAGE = 60;

export function ConnectionModels({ models, listed, nicknames, idLabel, disabled, catalogOnly, names, tag, input, example, onInput, onAdd, onModels, onNickname }: {
  models: readonly string[];
  listed: readonly string[];
  nicknames: Readonly<Record<string, string>>;
  /** "model ID", or "deployment name" on Azure. */
  idLabel: string;
  disabled: boolean;
  catalogOnly?: boolean;
  /** Names from a catalog, by model ID. */
  names?: ReadonlyMap<string, string>;
  /** One short fact beside a model: its plan, or an agent that can't use it. */
  tag?: (model: string) => string | null;
  input: string;
  example?: string;
  onInput: (input: string) => void;
  onAdd: () => void;
  onModels: (next: string[]) => void;
  onNickname: (model: string, nickname: string) => void;
}) {
  const [query, setQuery] = useState("");
  const [onlySelected, setOnlySelected] = useState(false);
  const [limit, setLimit] = useState(PAGE);
  const [naming, setNaming] = useState<string | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const nameBefore = useRef("");
  // The models chosen when this list opened stay on top: a row must not jump when it is ticked.
  const [first] = useState(models);
  useEffect(() => {
    if (naming) nameRef.current?.focus();
  }, [naming]);

  const selected = useMemo(() => new Set(models), [models]);
  const rows = useMemo(() => {
    const top = new Set(first);
    const rest = listed.filter(id => !top.has(id));
    const order = [...first, ...rest.filter(looksLikeChatModel), ...rest.filter(id => !looksLikeChatModel(id))];
    const placed = new Set(order);
    return [...models.filter(id => !placed.has(id)), ...order].map(id => ({ id, name: names?.get(id) ?? modelLabel(id) }));
  }, [first, listed, models, names]);
  const needle = query.trim().toLowerCase();
  const found = useMemo(() => rows.filter(({ id, name }) => (!onlySelected || selected.has(id)) && (!needle
    || id.toLowerCase().includes(needle) || name.toLowerCase().includes(needle)
    || tag?.(id)?.toLowerCase().includes(needle)
    || getModelNickname(nicknames, id)?.toLowerCase().includes(needle))), [needle, nicknames, onlySelected, rows, selected, tag]);

  const placeholder = example ? `e.g. ${example}` : `Enter a ${idLabel}`;

  return (
    <div className="apc-models">
      {!catalogOnly && <div className="apc-line">
        <input className="kit-input" value={input} placeholder={placeholder} aria-label={`Enter a ${idLabel}`} title={placeholder} disabled={disabled}
          autoComplete="off" spellCheck={false} onChange={e => onInput(e.target.value)}
          onKeyDown={e => { if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); onAdd(); } }} />
        <button type="button" className="kit-btn" disabled={disabled || !input.trim()} onClick={onAdd}><Plus aria-hidden /> Add</button>
      </div>}
      {(rows.length > 8 || query || onlySelected) && <div className="apc-models-bar">
        <ConnectionSearch label="Search models" value={query} onChange={value => { setQuery(value); setLimit(PAGE); }} />
        <div className="kit-seg" data-case="sentence" role="group" aria-label="Models to show">
          <button type="button" aria-pressed={!onlySelected} onClick={() => setOnlySelected(false)}>All</button>
          <button type="button" aria-pressed={onlySelected} onClick={() => setOnlySelected(true)}>Selected {models.length}</button>
        </div>
      </div>}
      {rows.length > 0 && <div className="apc-options">
        {found.slice(0, limit).map(({ id, name }) => {
          const on = selected.has(id);
          const nickname = getModelNickname(nicknames, id);
          const fact = tag?.(id);
          const modelId = catalogOnly ? decodeOpenCodeRegistryId(id)?.openCodeModelId ?? id : id;
          return (
            <div key={id} className="apc-option">
              <label>
                <input type="checkbox" checked={on} disabled={disabled}
                  onChange={e => onModels(e.target.checked ? [...models, id] : models.filter(m => m !== id))} />
                <span className="apc-option-name" title={id}>
                  <span>{nickname ?? name}</span>
                  {(nickname ?? name) !== modelId && <span className="apc-code">{modelId}</span>}
                </span>
                {fact && <span className="kit-tag">{fact}</span>}
              </label>
              {on && naming !== id && (
                <button type="button" className="kit-btn kit-btn-ghost" data-size="sm" disabled={disabled}
                  aria-label={`${nickname ? "Change the nickname of" : "Add a nickname for"} ${id}`} onClick={() => { nameBefore.current = nickname ?? ""; setNaming(id); }}>
                  <PencilSimple aria-hidden /> <span>Nickname</span>
                </button>
              )}
              {on && naming === id && (
                <input ref={nameRef} className="kit-input apc-option-nick" data-size="sm" maxLength={MODEL_NICKNAME_MAX} disabled={disabled}
                  aria-label={`Nickname for ${id}`} placeholder={name} defaultValue={nickname ?? ""}
                  onChange={e => onNickname(id, e.target.value)}
                  onBlur={() => setNaming(null)}
                  onKeyDown={e => {
                    if (e.nativeEvent.isComposing || (e.key !== "Enter" && e.key !== "Escape")) return;
                    e.preventDefault();
                    if (e.key === "Escape") onNickname(id, nameBefore.current);
                    setNaming(null);
                  }} />
              )}
            </div>
          );
        })}
        {found.length > limit && (
          <button type="button" className="apc-options-more" onClick={() => setLimit(count => count + PAGE)}>
            Show more ({found.length - limit})
          </button>
        )}
        {!found.length && <small>{onlySelected ? "No models selected." : "No matches."}</small>}
      </div>}
    </div>
  );
}
