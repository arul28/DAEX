import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { useSearchParams } from "react-router-dom";
import { Brain, Cpu, Cube, FlowArrow } from "@phosphor-icons/react";
import { BRAND } from "../../../shared/brand";
import type { OpenProjectBinding } from "../../../shared/types";
import type { VerifyHome, VerifyRepoConfig as Config, VerifyRepoConfigChange, VerifyRepoSummary } from "../../../shared/verify/verifyTypes";
import { SavedFlash, SettingsToggle } from "../settings/primitives";
import { useVerifySettings } from "./verifyActions";
import { VerifyAppSettings } from "./VerifyAppSettings";
import { VerifyComputeSettings } from "./VerifyComputeSettings";
import { VerifyMemorySettings } from "./VerifyMemorySettings";
import { VerifyRulesSettings } from "./VerifyRulesSettings";
import { CheckPrButton } from "./VerifyPrPicker";
import { VerifyBack, VerifyRepoAvatar } from "./verifyParts";
import type { VerifyPlaces } from "./verifyPlaces";

/** What each tab of a repository's settings gets. */
export type VerifySettingsProps = {
  summary: VerifyRepoSummary;
  config: Config;
  save: (change: VerifyRepoConfigChange) => Promise<boolean>;
  home: VerifyHome;
  places: VerifyPlaces;
  /** The repository on the computer that reviews it, or null while that computer is off. */
  pin: OpenProjectBinding | null;
};

const TABS = [
  { id: "rules", label: "Triggers & rules", icon: FlowArrow, View: VerifyRulesSettings },
  { id: "compute", label: "Model & computer", icon: Cpu, View: VerifyComputeSettings },
  { id: "app", label: "Snapshot & secrets", icon: Cube, View: VerifyAppSettings },
  { id: "memory", label: "Memory", icon: Brain, View: VerifyMemorySettings },
] as const;

/** One repository: whether it is on, and its settings on four tabs. Each change is saved as it is made. */
export function VerifyRepoConfig({ summary, home, places }: { summary: VerifyRepoSummary; home: VerifyHome; places: VerifyPlaces }) {
  const [params, setParams] = useSearchParams();
  const tab = TABS.find((entry) => entry.id === params.get("tab")) ?? TABS[0];
  const target = summary.config.computeConfig.target;
  const pin = target.kind === "own_machine" ? places.of(summary.repo).find((entry) => entry.machineKey === target.machineKey)?.pin ?? null : null;
  const { config, save, state } = useVerifySettings(summary, pin);
  const list = useRef<HTMLDivElement>(null);
  const open = (id: string) => setParams({ tab: id }, { replace: true });
  const move = (event: KeyboardEvent) => {
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    const next = (TABS.indexOf(tab) + step + TABS.length) % TABS.length;
    open(TABS[next]!.id);
    list.current?.querySelectorAll<HTMLButtonElement>("[role=tab]")[next]?.focus();
  };
  const props: VerifySettingsProps = { summary, config, save, home, places, pin };
  return (
    <div className="vf-page vf-config">
      <VerifyBack />
      <div className="kit-card vf-sheet" data-float="true">
      <header className="vf-config-head">
        <VerifyRepoAvatar repo={summary.repo} size={36} />
        <div><h1>{summary.repo}</h1><span>{config.enabled ? `${BRAND.VERIFY_TAB_LABEL} is on` : `${BRAND.VERIFY_TAB_LABEL} is off`}</span></div>
        <div className="vf-top-end">
          <span className="vf-saved">{state.kind === "saving" ? <span role="status">Saving…</span> : <SavedFlash state={{ kind: state.kind, message: state.message }} />}</span>
          <CheckPrButton summary={summary} recentRuns={home.recentRuns} places={places} />
          <span className="vf-toggle"><SettingsToggle checked={config.enabled} onChange={(enabled) => void save({ enabled })} label={`${BRAND.VERIFY_TAB_LABEL} for ${summary.repo}`} /></span>
        </div>
      </header>
      <div ref={list} className="vf-tabs" role="tablist" aria-label="Settings" onKeyDown={move}>
        {TABS.map(({ id, label, icon: Glyph }) => (
          <button key={id} type="button" role="tab" id={`vf-tab-${id}`} aria-selected={tab.id === id} aria-controls="vf-tab-panel" tabIndex={tab.id === id ? 0 : -1} onClick={() => open(id)}>
            <Glyph size={15} weight={tab.id === id ? "fill" : "regular"} aria-hidden />{label}
          </button>
        ))}
      </div>
      <div id="vf-tab-panel" role="tabpanel" aria-labelledby={`vf-tab-${tab.id}`} className="vf-tab-panel"><tab.View {...props} /></div>
      </div>
    </div>
  );
}

/** A titled group of settings. */
export function Group({ title, hint, aside, children }: { title: string; hint?: ReactNode; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className="vf-group">
      <header><div><h2>{title}</h2>{hint ? <p>{hint}</p> : null}</div>{aside}</header>
      {children}
    </section>
  );
}

/** Text that is saved when the person leaves it. A change from elsewhere shows unless they are typing, and text that could not be saved stays. */
export function useDraft(saved: string, commit: (text: string) => Promise<boolean> | void): { value: string; onChange: (text: string) => void; onBlur: () => void; dirty: boolean } {
  const [draft, setDraft] = useState<string | null>(null);
  const latest = useRef({ draft, saved, commit });
  latest.current = { draft, saved, commit };
  /** Counts what is typed, so a save clears only the text it was for. */
  const edits = useRef(0);
  /** The text on its way to the account. */
  const sending = useRef<{ text: string; edit: number } | null>(null);
  const flush = useRef(() => {
    const { draft: text, saved: before, commit: keep } = latest.current;
    if (text === null) return;
    if (sending.current?.text === text) { sending.current.edit = edits.current; return; }
    const kept = text === before ? undefined : keep(text);
    if (!kept) { setDraft(null); return; }
    const sent = { text, edit: edits.current };
    sending.current = sent;
    void kept.then((ok) => {
      if (sending.current === sent) sending.current = null;
      if (ok && sent.edit === edits.current) setDraft(null);
    });
  }).current;
  // Another tab or page opened with the field still focused: what was typed is kept.
  useEffect(() => flush, [flush]);
  const onChange = useRef((text: string) => { edits.current += 1; setDraft(text); }).current;
  return { value: draft ?? saved, onChange, onBlur: flush, dirty: draft !== null && draft !== saved };
}

/** A list written as text: commands one a line, where the same one can come twice, or names with commas. */
export function ListField({ id, label, hint, value, placeholder, onSave, lines = false }: { id: string; label: string; hint?: string; value: readonly string[]; placeholder: string; onSave: (value: string[]) => Promise<boolean> | void; lines?: boolean }) {
  const text = value.join(lines ? "\n" : ", ");
  const field = useDraft(text, (next) => {
    const written = next.split(lines ? "\n" : /[\n,]/).map((item) => item.trim()).filter(Boolean);
    const items = lines ? written : [...new Set(written)];
    return items.join("\n") === value.join("\n") ? undefined : onSave(items);
  });
  return (
    <div className="vf-field">
      <label htmlFor={id}>{label}</label>
      {lines
        ? <textarea id={id} className="kit-input vf-mono" rows={Math.min(6, Math.max(2, field.value.split("\n").length))} value={field.value} placeholder={placeholder} spellCheck={false} onChange={(event) => field.onChange(event.target.value)} onBlur={field.onBlur} />
        : <input id={id} className="kit-input vf-mono" value={field.value} placeholder={placeholder} spellCheck={false} autoComplete="off" onChange={(event) => field.onChange(event.target.value)} onBlur={field.onBlur} onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur(); }} />}
      {hint ? <small>{hint}</small> : null}
    </div>
  );
}
