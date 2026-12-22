import React, { useEffect, useRef, useState } from "react";
import { ArrowRight, CaretRight, ChatsCircle, Check, CheckCircle, CircleNotch, FolderSimple, Globe, Monitor, ShieldCheck, Star, Terminal, WarningCircle } from "@phosphor-icons/react";
import type { T3Preferences, T3Progress, T3Project, T3Request, T3Review } from "../../../shared/t3Import";
import { BUILT_IN_BROWSER_SEARCH_ENGINES, type BuiltInBrowserSearchEngineId } from "../../../shared/types/builtInBrowser";
import { BRAND } from "../../../shared/brand";
import { basenameCrossPlatform } from "../../../shared/pathDisplay";
import { T3ImportHeader } from "./T3ImportHeader";
import { matchT3Model } from "../../../shared/t3Model";
import { MODEL_REGISTRY } from "../../../shared/modelRegistry";
import "./t3Import.css";

type Props = {
  fontSize: number;
  searchEngine?: BuiltInBrowserSearchEngineId;
  applyPreferences: (patch: T3Preferences) => Promise<void>;
  onClose: (roots: string[]) => void;
};

const count = (project: T3Project) => project.active + project.snoozed + project.settled;
const plural = (n: number, noun: string) => n.toLocaleString() + " " + noun + (n === 1 ? "" : "s");
const engineName = (id: string) => BUILT_IN_BROWSER_SEARCH_ENGINES.find(item => item.id === id)?.label ?? "Custom";
const invoke = (request: T3Request) => window.ade.app.t3Import!(request);

export function T3ImportDialog({ fontSize, searchEngine, applyPreferences, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [review, setReview] = useState<T3Review>();
  // Absent means untouched, false adds the checkout, true also copies chats.
  const [selected, setSelected] = useState<Map<string, boolean>>(new Map());
  const [font, setFont] = useState(false);
  const [search, setSearch] = useState(false);
  const [stars, setStars] = useState(false);
  const [portable, setPortable] = useState<T3Preferences>();
  const [fileStatus, setFileStatus] = useState("");
  const [choosing, setChoosing] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [progress, setProgress] = useState<T3Progress>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [preferencesSaved, setPreferencesSaved] = useState(false);
  const registered = useRef(new Set<string>());
  const [attempt, setAttempt] = useState(0);
  const alive = useRef(false);
  const preview = useRef<ReturnType<typeof invoke> | null>(null);
  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    alive.current = true;
    return () => { alive.current = false; node.close(); };
  }, []);

  useEffect(() => {
    let cancelled = false;
    preview.current ??= invoke({ action: "preview" });
    void preview.current.then(result => {
      if (result.kind !== "review") throw new Error();
      if (!cancelled) setReview(result.review);
    }).catch(() => {
      if (!cancelled) setError("Couldn’t read T3 Code. Close it, check that the database is available and try again.");
    });
    return () => { cancelled = true; };
  }, [attempt]);

  const projects = review?.projects ?? [];
  const prefs = portable ?? review?.preferences;
  const favorites = prefs?.favorites ?? [];
  const favoriteNames = favorites.map(model => {
    const id = matchT3Model(model, MODEL_REGISTRY)?.modelId;
    return MODEL_REGISTRY.find(row => row.id === id)?.displayName;
  }).join(", ");
  const canFont = prefs?.fontSize != null && prefs.fontSize !== fontSize;
  const canSearch = searchEngine && prefs?.searchEngine && prefs.searchEngine !== searchEngine;
  const addable = projects.filter(p => !p.existing);
  const hasChats = projects.some(p => count(p) > 0);
  const newRoots = addable.filter(p => selected.has(p.root)).length;
  const chats = projects.reduce((sum, p) => sum + (selected.get(p.root) ? count(p) : 0), 0);
  const processed = progress ? progress.copied + progress.existing + progress.skipped : 0;
  const settings = Number(font && canFont) + Number(search && !!canSearch) + Number(stars && !!favorites.length);
  const changes = [newRoots && plural(newRoots, "new project"), chats && plural(chats, "chat"), settings && plural(settings, "preference")].filter(Boolean);
  const changed = changes.length > 0;

  function selectProject(project: T3Project, action: "project" | "chats") {
    setSelected(previous => {
      const next = new Map(previous);
      if (action === "project") {
        if (!next.delete(project.root)) next.set(project.root, false);
      } else if (project.existing && next.get(project.root)) {
        next.delete(project.root);
      } else {
        next.set(project.root, !next.get(project.root));
      }
      return next;
    });
  }

  const close = () => { if (!busy && !choosing) onClose([...registered.current]); };
  const retry = () => {
    preview.current = null;
    setError("");
    setSelected(new Map());
    setStars(false);
    setFileStatus("");
    setPortable(undefined);
    setStopping(false);
    setFont(false);
    setSearch(false);
    setPreferencesSaved(false);
    setReview(undefined);
    setProgress(undefined);
    setAttempt(value => value + 1);
  };

  async function file(action: "savePreferences" | "pickPreferences") {
    if (!review || choosing) return;
    setChoosing(true);
    setFileStatus("");
    try {
      const result = await invoke({ action, token: review.token });
      if (result.kind !== "file") throw new Error();
      if (result.saved) setFileStatus("Saved. Open this file in the same review on your other computer.");
      if (result.preferences) {
        setPortable(result.preferences);
        setFont(false);
        setSearch(false);
        setStars(false);
        setFileStatus("Showing preferences from your file. Choose the changes above.");
      }
    } catch {
      setFileStatus(action === "pickPreferences" ? "Choose a preferences file saved from this review." : "Couldn’t save. Choose a new filename.");
    } finally { setChoosing(false); }
  }

  async function start() {
    if (!review || busy || choosing || !changed) return;
    setBusy(true);
    setError("");
    const token = review.token;
    try {
      let response = await invoke({
        action: "start", token, projects: Array.from(selected, ([root, copyChats]) => ({ root, copyChats })),
      });
      while (response.kind === "progress" && alive.current) {
        const next = response.progress;
        for (const root of next.roots) registered.current.add(root);
        setProgress(next);
        if (next.done) {
          if (next.error || next.stopped) return;
          const patch: T3Preferences = {};
          if (stars && favorites.length) patch.favorites = favorites;
          if (font && canFont) patch.fontSize = prefs?.fontSize;
          if (search && canSearch) patch.searchEngine = prefs?.searchEngine;
          try {
            if (Object.keys(patch).length) {
              await applyPreferences(patch);
              setPreferencesSaved(true);
            }
          } catch {
            setError("Some preferences couldn’t be saved. Review them again in Settings.");
          }
          return;
        }
        await new Promise(resolve => window.setTimeout(resolve, 350));
        response = await invoke({ action: "progress", token });
      }
    } catch {
      setError("Couldn’t confirm the import. Review again to check what’s available. Existing copies are kept.");
    } finally { setBusy(false); }
  }

  const finished = progress?.done && !busy;
  const failed = error || progress?.error;
  const scanning = !review && !error;
  const interrupted = !!failed || !!(finished && progress?.stopped);
  const hasDevice = canFont || canSearch || favorites.length > 0;
  const empty = !projects.length && !hasDevice;
  const title = busy ? "Importing from T3 Code" : finished ? (progress.stopped ? "Import stopped" : failed ? "Import interrupted" : "Import complete")
    : failed ? "Couldn’t open the import" : "Import from T3 Code";
  const subtitle = scanning ? "Looking for projects and preferences on this computer…"
    : busy ? "You can stop at any time. Completed copies will stay."
    : interrupted ? "You can try again without duplicating chats."
    : finished ? "Your originals are still in T3 Code."
    : projects.length ? "Add projects with or without their chats. Your originals stay in T3 Code."
    : hasDevice ? "Choose which preferences to use on this computer." : "No compatible projects or preferences found here.";

  return (
    <dialog className="t3-dialog" ref={dialog} onCancel={event => { event.preventDefault(); close(); }} aria-labelledby="t3-title">
      <T3ImportHeader title={title} subtitle={subtitle}
        state={busy ? "importing" : interrupted ? "warning" : scanning ? "loading" : finished ? "success" : "review"}
        onClose={busy || choosing ? undefined : close} />
      <div className="t3-body">
        {failed && <p role="alert" className="t3-warning">{failed}</p>}
        {scanning ? <div className="t3-skeleton" role="status" aria-label="Scanning T3 Code">
          {[1, 2, 3].map(n => <div key={n}><i/><i/><i/></div>)}
        </div> : busy || progress ? (
          <div role="status" className="t3-status">
            {busy && <>
              <div className="t3-section">
                <strong><CircleNotch className="t3-spin" size={16} />
                  {stopping ? "Finishing this batch…" : progress?.done ? "Saving preferences…"
                    : progress?.currentRoot ? "Copying chats from " + basenameCrossPlatform(progress.currentRoot) : "Preparing your selection…"}
                </strong>
                {!!progress?.total && <span>{processed.toLocaleString()} of {plural(progress.total, "chat")}</span>}
              </div>
              <progress aria-label="Import progress" max={progress?.total || 1} value={progress?.total ? processed : undefined} />
            </>}
            {progress && <ul className="t3-summary">
              {!!progress.roots.length && <li><FolderSimple weight="duotone" />{plural(progress.roots.length, "project")} ready<CheckCircle weight="fill" /></li>}
              {!!progress.copied && <li><ChatsCircle weight="duotone" />{plural(progress.copied, "chat")} copied<CheckCircle weight="fill" /></li>}
              {!!progress.existing && <li><ChatsCircle weight="duotone" />{plural(progress.existing, "chat")} already in {BRAND.NAME}</li>}
              {preferencesSaved && <li><Monitor weight="duotone" />Selected preferences saved<CheckCircle weight="fill" /></li>}
            </ul>}
            {!!progress?.skipped && <p className="t3-warning"><WarningCircle size={17} />
              {plural(progress.skipped, "chat")} skipped. Some were incomplete, changed, too large or conflicted with an existing file.</p>}
            {finished && progress && !!progress.roots.length && <p className="t3-guide">{progress.copied + progress.existing > 0
              ? <>Open a project and select <strong>Work</strong> to see its chats in the sidebar. Reply to start a new chat with the previous messages.</>
              : "Open your projects from the project picker."}</p>}
          </div>
        ) : review ? <>
          {!!projects.length && <section aria-labelledby="t3-projects-title">
            <div className="t3-section">
              <h3 id="t3-projects-title">Projects</h3>
              <div className="t3-bulk">
                {selected.size > 0 && <button type="button" onClick={() => setSelected(new Map())}>Clear</button>}
                {newRoots < addable.length && <button type="button" onClick={() => {
                  const next = new Map(selected);
                  for (const project of addable) if (!next.has(project.root)) next.set(project.root, false);
                  setSelected(next);
                }}>Select all projects</button>}
                {hasChats && projects.some(p => count(p) && !selected.get(p.root)) && <button type="button" onClick={() => {
                  const next = new Map(selected);
                  for (const project of projects) if (count(project)) next.set(project.root, true);
                  setSelected(next);
                }}>Copy all chats</button>}
              </div>
            </div>
            <div className="t3-list t3-projects">
              {projects.map(project => {
                const name = basenameCrossPlatform(project.root);
                const n = count(project);
                const copy = !!selected.get(project.root);
                const status = (["active", "snoozed", "settled"] as const)
                  .map(key => project[key].toLocaleString() + " " + key).join(" · ");
                return <div key={project.root} className="t3-project" data-selected={selected.has(project.root)}>
                  <label className="t3-project-name" title={project.root}>
                    <input type="checkbox" aria-label={project.existing ? name + " already added" : "Add " + name}
                      disabled={project.existing} checked={project.existing || selected.has(project.root)} onChange={() => selectProject(project, "project")} />
                    <Check weight="bold" aria-hidden="true" />
                    <FolderSimple className="t3-folder" weight="duotone" size={23} />
                    <span className="t3-grow"><span className="t3-name"><strong>{name}</strong>
                      {project.existing && <small>Already added</small>}</span>
                      <bdi className="t3-path">{project.root}</bdi>
                    </span>
                  </label>
                  {n > 0 ? <button type="button" className="t3-copy" aria-pressed={copy}
                    aria-label={`Copy ${plural(n, "chat")} from ${name}`} title={status}
                    onClick={() => selectProject(project, "chats")}>
                    {copy ? <Check weight="bold" /> : <ChatsCircle size={15} />}
                    {copy ? plural(n, "chat") : "Copy " + plural(n, "chat")}
                  </button> : <span className="t3-none">No chats</span>}
                </div>;
              })}
            </div>
            {hasChats && <div className="t3-guide">
              <ChatsCircle size={17} weight="duotone" />
              <p>Open a project and select <strong>Work</strong> to find its chats. Reply to start a new chat with that history.
                Synced projects can share chat text across your devices.</p>
            </div>}
          </section>}
          {hasDevice && <section aria-labelledby="t3-prefs-title">
            <div className="t3-section"><h3 id="t3-prefs-title">{portable ? "Preferences from file" : "Preferences"}</h3></div>
            <div className="t3-prefs">
              {canFont && <label><Terminal size={18}/><strong className="t3-grow">Terminal text size</strong>
                <span className="t3-value">{fontSize} px <ArrowRight /> <b>{prefs?.fontSize} px</b></span>
                <input role="switch" type="checkbox" checked={font} onChange={e => setFont(e.target.checked)} /></label>}
              {canSearch && prefs.searchEngine && <label><Globe size={18}/><strong className="t3-grow">Browser search</strong>
                <span className="t3-value">{engineName(searchEngine)} <ArrowRight /> <b>{engineName(prefs.searchEngine)}</b></span>
                <input role="switch" type="checkbox" checked={search} onChange={e => setSearch(e.target.checked)} /></label>}
              {!!favorites.length && <label><Star size={18}/><span className="t3-grow"><strong>Add to account favorites</strong>
                <span className="t3-models">{favoriteNames}</span></span>
                <input role="switch" type="checkbox" checked={stars} onChange={e => setStars(e.target.checked)} /></label>}
            </div>
          </section>}
          {review.warnings.map(warning => <p className="t3-warning" key={warning}>{warning}</p>)}
          <details className="t3-portable" open={empty || undefined}>
            <summary><Monitor size={16} /> Preferences from another computer <CaretRight size={13} /></summary>
            <p>Save the terminal size, search engine and favorite models from the other computer. Open that file here to choose what to use.</p>
            <div>
              {!portable && Object.values(review.preferences).some(Boolean) && <button type="button" disabled={choosing} onClick={() => void file("savePreferences")}>Save file</button>}
              <button type="button" disabled={choosing} onClick={() => void file("pickPreferences")}>Open file…</button>
              {portable && <button type="button" disabled={choosing} onClick={() => {
                setPortable(undefined); setFileStatus(""); setStars(false); setFont(false); setSearch(false);
              }}>Use local preferences</button>}
            </div>
            {fileStatus && <p role="status">{fileStatus}</p>}
          </details>
        </> : null}
      </div>
      <footer className="t3-footer">
        {!!review && !progress && !busy && !failed && <div className="t3-total">
          <strong aria-live="polite">{changes.join(" · ")}</strong>
          <span><ShieldCheck size={15} /> Sign-ins, scripts and permissions stay in T3 Code.</span>
        </div>}
        {busy ? <button type="button" disabled={!progress || stopping || progress.done} onClick={() => {
          setStopping(true);
          if (review) void invoke({ action: "stop", token: review.token }).catch(() => {
            setStopping(false);
            setError("Couldn’t stop this batch.");
          });
        }}>{stopping ? "Stopping…" : "Stop after this batch"}</button> : <>
          <button type="button" disabled={choosing} className={finished && !interrupted ? "t3-primary" : ""} onClick={close}>{finished ? "Done" : "Cancel"}</button>
          {interrupted ? <button type="button" className="t3-primary" onClick={retry}>Review again</button>
            : review && !progress && !empty && <button type="button" className="t3-primary" disabled={!changed || choosing} onClick={() => void start()}>
              Import <ArrowRight weight="bold" />
            </button>}
        </>}
      </footer>
    </dialog>
  );
}
