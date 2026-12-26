/**
 * The Models field of a custom provider: names typed by hand, plus "Load
 * models", which asks the provider's server for its list and shows it to pick
 * from.
 *
 * The text is the one value. A tick adds that name to it and a second tick
 * takes it out, so names typed by hand always stay, listed or not.
 */
import React, { useEffect, useMemo, useRef, useState } from "react";
import type { AiProviderModelListResult } from "../../../../../shared/types/config";
import { BRAND } from "../../../../../shared/brand";
import { providerActionMessage } from "../providerErrorMessage";
import "./providerModelsField.css";

/** More rows than this are not drawn at once; search narrows them. */
const MAX_ROWS = 200;

export function parseModelNames(text: string): string[] {
  return [...new Set(text.split(",").map((entry) => entry.trim()).filter(Boolean))];
}

export function ProviderModelsField({
  value,
  onChange,
  source,
  problem,
  onLoad,
}: {
  value: string;
  onChange: (value: string) => void;
  /** Changes when the list on screen no longer belongs to the form's endpoint, protocol or key. */
  source: string;
  /** Why the list cannot be asked for yet, or null. */
  problem: () => string | null;
  onLoad: () => Promise<AiProviderModelListResult>;
}) {
  const [outcome, setOutcome] = useState<{ source: string; result: AiProviderModelListResult } | null>(null);
  const [loadingSource, setLoadingSource] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const latestSource = useRef(source);
  latestSource.current = source;

  const chosen = useMemo(() => parseModelNames(value), [value]);
  const chosenSet = useMemo(() => new Set(chosen), [chosen]);
  const loading = loadingSource === source;
  const result = outcome?.source === source ? outcome.result : null;
  const models = result?.ok ? result.models : null;
  const matches = useMemo(() => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    return (models ?? []).filter((id) => {
      const name = id.toLowerCase();
      return words.every((word) => name.includes(word));
    });
  }, [models, query]);

  // The field is the form's last one, so a list opens below the fold.
  const list = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (models) list.current?.scrollIntoView({ block: "nearest" });
  }, [models]);

  const load = async () => {
    if (loading) return;
    const asked = source;
    const settle = (next: AiProviderModelListResult) => {
      // The endpoint or key changed while the server answered: not this form's list.
      if (latestSource.current === asked) setOutcome({ source: asked, result: next });
    };
    const blocked = problem();
    if (blocked) return settle({ ok: false, message: blocked });
    setLoadingSource(asked);
    setQuery("");
    try {
      settle(await onLoad());
    } catch (err) {
      settle({ ok: false, message: providerActionMessage(err, `${BRAND.NAME} could not load the models. Try again.`) });
    } finally {
      setLoadingSource((current) => (current === asked ? null : current));
    }
  };

  const toggle = (id: string) => {
    onChange((chosenSet.has(id) ? chosen.filter((name) => name !== id) : [...chosen, id]).join(", "));
  };

  return (
    <div className="ade-provider-models">
      <label className="ade-provider-models-label" htmlFor="ade-provider-models-names">Models</label>
      <div className="ade-provider-models-entry">
        <input
          id="ade-provider-models-names"
          className="kit-input"
          data-size="sm"
          value={value}
          spellCheck={false}
          placeholder="model-a, model-b"
          onChange={(event) => onChange(event.target.value)}
        />
        <button type="button" className="kit-btn" data-size="sm" disabled={loading} onClick={() => void load()}>
          {loading ? "Loading…" : "Load models"}
        </button>
      </div>
      <span className="ade-provider-models-help">
        Shown under this provider in the model picker. Load the list from the endpoint, or type names, comma separated.
      </span>
      <div role="status">
        {result && !result.ok ? <span className="ade-provider-models-problem">{result.message}</span> : null}
      </div>
      {models ? (
        <div ref={list} className="ade-provider-models-list">
          <div className="ade-provider-models-search">
            <input
              className="kit-input"
              data-size="sm"
              type="search"
              aria-label="Search models"
              placeholder={`Search ${models.length.toLocaleString()} model${models.length === 1 ? "" : "s"}`}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
            <span>{chosen.length.toLocaleString()} chosen</span>
          </div>
          <div className="ade-provider-models-rows">
            {matches.slice(0, MAX_ROWS).map((id) => (
              <label key={id} title={id}>
                <input type="checkbox" checked={chosenSet.has(id)} onChange={() => toggle(id)} />
                <span>{id}</span>
              </label>
            ))}
            {matches.length === 0 ? <p>No model matches. You can type its name above.</p> : null}
            {matches.length > MAX_ROWS ? (
              <p>Showing {MAX_ROWS} of {matches.length.toLocaleString()}. Search to see the others.</p>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}
