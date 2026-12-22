import React, { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { ArrowRight, CaretRight, ChatsCircle, Check, CheckCircle, CircleNotch, FolderSimple, Globe, Monitor, ShieldCheck, Star, Terminal } from "@phosphor-icons/react";
import type { T3Preferences, T3Progress, T3Project, T3Request, T3Review } from "../../../shared/t3Import";
import { BUILT_IN_BROWSER_SEARCH_ENGINES, type BuiltInBrowserSearchEngineId } from "../../../shared/types/builtInBrowser";
import { BRAND } from "../../../shared/brand";
import { basenameCrossPlatform } from "../../../shared/pathDisplay";
import { matchT3Model } from "../../../shared/t3Model";
import { MODEL_REGISTRY } from "../../../shared/modelRegistry";
import { RECENT_PROJECTS_CHANGED_EVENT } from "../../lib/recentProjectsEvents";
import { SettingsToggle } from "../settings/primitives";
import { Dialog, type DialogAction } from "../ui/dialog";
import { Banner, NoticeButton } from "../ui/notice";
import { usePortalContainer } from "../ui/portalContainer";
import { T3ImportHeader, type T3ImportHeaderState } from "./T3ImportHeader";
import "./t3Import.css";

type Props = {
  fontSize: number;
  searchEngine?: BuiltInBrowserSearchEngineId;
  applyPreferences: (patch: T3Preferences) => Promise<void>;
  onClose: (roots: string[]) => void;
};

type Phase = "scanning" | "review" | "importing" | "done" | "stopped" | "failed";

const HEADER_STATE: Record<Phase, T3ImportHeaderState> = {
  scanning: "loading", review: "review", importing: "importing", done: "success", stopped: "warning", failed: "warning",
};
const POLL_MS = 350;
/** Polls that may fail in a row before the import counts as lost: one slow answer is not a failure. */
const POLL_RETRIES = 5;

const count = (project: T3Project) => project.active + project.snoozed + project.settled;
const plural = (n: number, noun: string) => n.toLocaleString() + " " + noun + (n === 1 ? "" : "s");
const engineName = (id: string) => BUILT_IN_BROWSER_SEARCH_ENGINES.find(item => item.id === id)?.label ?? "Custom";
function invoke(request: T3Request) {
  const bridge = window.ade.app.t3Import;
  return bridge ? bridge(request) : Promise.reject(new Error("T3 Code import is unavailable."));
}

async function poll(token: string) {
  for (let failures = 1; ; failures++) {
    await new Promise(resolve => window.setTimeout(resolve, POLL_MS));
    try { return await invoke({ action: "progress", token }); } catch (error) {
      if (failures >= POLL_RETRIES) throw error;
    }
  }
}

function Preference({ icon, title, note, change, checked, onChange }: {
  icon: ReactNode;
  title: string;
  note?: string;
  change?: readonly [from: string, to: string];
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return <label className="t3-pref">{icon}
    <span className="t3-grow"><strong>{title}</strong>{note && <span className="t3-models">{note}</span>}</span>
    {change && <span className="t3-value">{change[0]} <ArrowRight aria-hidden /> <b>{change[1]}</b></span>}
    <SettingsToggle checked={checked} onChange={onChange} label={title} />
  </label>;
}

export function T3ImportDialog({ fontSize, searchEngine, applyPreferences, onClose }: Props) {
  const container = usePortalContainer();
  const headingId = useId();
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
  const [attempt, setAttempt] = useState(0);
  const registered = useRef(new Set<string>());
  const alive = useRef(false);
  // A second click lands before React shows the button as busy.
  const acting = useRef(false);
  const preview = useRef<ReturnType<typeof invoke> | null>(null);
  useEffect(() => {
    alive.current = true;
    const added = registered.current;
    return () => {
      alive.current = false;
      if (added.size) window.dispatchEvent(new Event(RECENT_PROJECTS_CHANGED_EVENT));
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    preview.current ??= invoke({ action: "preview" });
    void preview.current.then(result => {
      if (cancelled) return;
      if (result.kind === "running") setError("An import is still running. Give it a moment, then review again.");
      else if (result.kind === "review") setReview(result.review);
      else throw new Error("Unexpected answer");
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
  const newFont = (from?: T3Preferences) => from?.fontSize != null && from.fontSize !== fontSize ? from.fontSize : undefined;
  const newSearch = (from?: T3Preferences) =>
    searchEngine && from?.searchEngine && from.searchEngine !== searchEngine ? from.searchEngine : undefined;
  const nextFont = newFont(prefs);
  const nextSearch = newSearch(prefs);
  const hasDevice = nextFont != null || nextSearch != null || favorites.length > 0;
  const addable = projects.filter(p => !p.existing);
  const newRoots = addable.filter(p => selected.has(p.root)).length;
  const chats = projects.reduce((sum, p) => sum + (selected.get(p.root) ? count(p) : 0), 0);
  const processed = progress ? progress.copied + progress.existing + progress.skipped : 0;
  const settings = Number(font && nextFont != null) + Number(search && nextSearch != null) + Number(stars && favorites.length > 0);
  const changes = [newRoots && plural(newRoots, "new project"), chats && plural(chats, "chat"), settings && plural(settings, "preference")].filter(Boolean);
  const changed = changes.length > 0;
  const failure = error || progress?.error;
  const empty = !projects.length && !hasDevice;

  let phase: Phase = review ? "review" : "scanning";
  if (busy) phase = "importing";
  else if (failure) phase = "failed";
  else if (progress?.done) phase = progress.stopped ? "stopped" : "done";
  const interrupted = phase === "failed" || phase === "stopped";

  let reviewLine = "No compatible projects or preferences found here.";
  if (projects.length) reviewLine = "Add projects with or without their chats. Your originals stay in T3 Code.";
  else if (hasDevice) reviewLine = "Choose which preferences to use on this computer.";
  const words: Record<Phase, readonly [title: string, subtitle: string]> = {
    scanning: ["Import from T3 Code", "Looking for projects and preferences on this computer…"],
    review: ["Import from T3 Code", reviewLine],
    importing: ["Importing from T3 Code", "You can stop at any time. Completed copies will stay."],
    done: ["Import complete", "Your originals are still in T3 Code."],
    stopped: ["Import stopped", "You can try again without duplicating chats."],
    failed: [progress ? "Import interrupted" : "Couldn’t open the import", "You can try again without duplicating chats."],
  };
  const [title, subtitle] = words[phase];

  let working = "Preparing your selection…";
  if (stopping) working = "Finishing this batch…";
  else if (progress?.done) working = "Saving preferences…";
  else if (progress?.currentRoot) working = "Copying chats from " + basenameCrossPlatform(progress.currentRoot);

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

  function choosePreferences(from?: T3Preferences) {
    setPortable(from);
    setFont(false);
    setSearch(false);
    setStars(false);
  }

  const close = () => { if (!busy && !choosing) onClose([...registered.current]); };
  function retry() {
    preview.current = null;
    choosePreferences();
    setError("");
    setSelected(new Map());
    setFileStatus("");
    setStopping(false);
    setPreferencesSaved(false);
    setReview(undefined);
    setProgress(undefined);
    setAttempt(value => value + 1);
  }

  async function file(action: "savePreferences" | "pickPreferences") {
    if (!review || acting.current) return;
    acting.current = true;
    setChoosing(true);
    setFileStatus("");
    try {
      const result = await invoke({ action, token: review.token });
      if (result.kind !== "file") throw new Error("Unexpected answer");
      if (result.saved) setFileStatus("Saved. Open this file in the same review on your other computer.");
      if (result.preferences) {
        const from = result.preferences;
        choosePreferences(from);
        setFileStatus(newFont(from) != null || newSearch(from) != null || from.favorites?.length
          ? "Showing preferences from your file. Choose the changes above."
          : "Those preferences already match this computer.");
      }
    } catch {
      setFileStatus(action === "pickPreferences" ? "Choose a preferences file saved from this review." : "Couldn’t save. Choose a new filename.");
    } finally {
      acting.current = false;
      setChoosing(false);
    }
  }

  async function start() {
    if (!review || acting.current || !changed) return;
    acting.current = true;
    setBusy(true);
    setError("");
    const token = review.token;
    try {
      let response = await invoke({
        action: "start", token, projects: Array.from(selected, ([root, copyChats]) => ({ root, copyChats })),
      });
      // Goes on when the page is left: main copies either way, and the chosen
      // preferences are saved at the end.
      while (response.kind === "progress") {
        const next = response.progress;
        for (const root of next.roots) registered.current.add(root);
        setProgress(next);
        if (next.done) {
          if (next.error || next.stopped) return;
          const patch: T3Preferences = {};
          if (stars && favorites.length) patch.favorites = favorites;
          if (font && nextFont != null) patch.fontSize = nextFont;
          if (search && nextSearch != null) patch.searchEngine = nextSearch;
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
        response = await poll(token);
      }
    } catch {
      setError("Couldn’t confirm the import. Review again to check what’s available. Existing copies are kept.");
    } finally {
      acting.current = false;
      setBusy(false);
      // The page left first, so its own note about new projects came too early.
      if (!alive.current && registered.current.size) window.dispatchEvent(new Event(RECENT_PROJECTS_CHANGED_EVENT));
    }
  }

  function stop() {
    if (!review) return;
    setStopping(true);
    void invoke({ action: "stop", token: review.token }).catch(() => {
      // Still copying: let the person press Stop again.
      setStopping(false);
    });
  }

  const actions: DialogAction[] = [];
  if (phase === "importing") {
    actions.push({
      label: stopping ? "Stopping…" : "Stop after this batch", variant: "secondary",
      disabled: !progress || stopping || progress.done, onClick: stop,
    });
  } else {
    if (interrupted) actions.push({ label: "Review again", onClick: retry, autoFocus: true });
    if (phase === "review" && !empty) actions.push({ label: "Import", disabled: !changed || choosing, onClick: () => void start() });
    if (phase === "done") actions.push({ label: "Done", onClick: close, autoFocus: true });
    else actions.push({ label: progress ? "Close" : "Cancel", variant: "secondary", disabled: choosing, onClick: close });
  }

  return (
    <Dialog
      open
      onOpenChange={next => { if (!next) close(); }}
      title={title}
      hideHeader
      titleInBody
      placement="top"
      width={636}
      container={container}
      tone="accent"
      dismissible={!busy && !choosing}
      // The choices here are the work: a stray click outside must not lose them.
      closeOnScrimClick={false}
      focusKey={phase}
      bodyPadding={false}
      // The header stays put; only the part under it scrolls.
      scrollBody={false}
      bodyStyle={{ display: "flex", flexDirection: "column" }}
      panelClassName="t3-dialog"
      footerStart={phase === "review" ? <div className="t3-total">
        <strong aria-live="polite">{changes.join(" · ")}</strong>
        <span><ShieldCheck size={15} aria-hidden /> Sign-ins, scripts and permissions stay in T3 Code.</span>
      </div> : undefined}
      actions={actions}
    >
      <T3ImportHeader title={title} subtitle={subtitle} state={HEADER_STATE[phase]} onClose={busy || choosing ? undefined : close} />
      <div className="t3-body">
        {failure && !busy && <Banner model={{ id: "t3-import-failed", tone: "error", title: failure, report: { surface: "t3_import" } }} />}
        {phase === "scanning" && <div className="t3-skeleton" role="status" aria-label="Scanning T3 Code">
          {[1, 2, 3].map(n => <div key={n}><i/><i/><i/></div>)}
        </div>}
        {phase === "importing" && <>
          <div className="t3-section">
            <strong><CircleNotch className="t3-spin" size={16} aria-hidden />{working}</strong>
            {!!progress?.total && <span>{processed.toLocaleString()} of {plural(progress.total, "chat")}</span>}
          </div>
          <progress aria-label="Import progress" max={progress?.total || 1} value={progress?.total ? processed : undefined} />
        </>}
        {progress && <>
          <ul className="t3-summary">
            {!!progress.roots.length && <li><FolderSimple weight="duotone" aria-hidden />{plural(progress.roots.length, "project")} ready<CheckCircle weight="fill" aria-hidden /></li>}
            {!!progress.copied && <li><ChatsCircle weight="duotone" aria-hidden />{plural(progress.copied, "chat")} copied<CheckCircle weight="fill" aria-hidden /></li>}
            {!!progress.existing && <li><ChatsCircle weight="duotone" aria-hidden />{plural(progress.existing, "chat")} already in {BRAND.NAME}</li>}
            {preferencesSaved && <li><Monitor weight="duotone" aria-hidden />Selected preferences saved<CheckCircle weight="fill" aria-hidden /></li>}
          </ul>
          {!!progress.skipped && phase !== "importing" && <Banner model={{
            id: "t3-import-skipped", tone: "warning", report: false,
            title: plural(progress.skipped, "chat") + " skipped",
            detail: "Some were incomplete, changed, too large or conflicted with an existing file.",
          }} />}
          {phase !== "importing" && !!progress.roots.length && <p className="t3-guide">{progress.copied + progress.existing > 0
            ? <span>Open a project and select <strong>Work</strong> to see its chats in the sidebar. Reply to start a new chat with the previous messages.</span>
            : "Open your projects from the project picker."}</p>}
        </>}
        {phase === "review" && review && <>
          {!!projects.length && <section aria-labelledby={headingId + "projects"}>
            <div className="t3-section">
              <h3 id={headingId + "projects"}>Projects</h3>
              <div className="t3-bulk">
                {selected.size > 0 && <NoticeButton tone="accent" action={{ label: "Clear", variant: "link", onClick: () => setSelected(new Map()) }} />}
                {newRoots < addable.length && <NoticeButton tone="accent" action={{ label: "Select all projects", variant: "link", onClick: () => {
                  const next = new Map(selected);
                  for (const project of addable) if (!next.has(project.root)) next.set(project.root, false);
                  setSelected(next);
                } }} />}
                {projects.some(p => count(p) && !selected.get(p.root)) && <NoticeButton tone="accent" action={{ label: "Copy all chats", variant: "link", onClick: () => {
                  const next = new Map(selected);
                  for (const project of projects) if (count(project)) next.set(project.root, true);
                  setSelected(next);
                } }} />}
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
                    <Check weight="bold" aria-hidden />
                    <FolderSimple className="t3-folder" weight="duotone" size={23} aria-hidden />
                    <span className="t3-grow"><span className="t3-name"><strong>{name}</strong>
                      {project.existing && <small>Already added</small>}</span>
                      <bdi className="t3-path">{project.root}</bdi>
                    </span>
                  </label>
                  {n > 0 ? <button type="button" className="t3-copy" aria-pressed={copy}
                    aria-label={`Copy ${plural(n, "chat")} from ${name}`} title={status}
                    onClick={() => selectProject(project, "chats")}>
                    {copy ? <Check weight="bold" aria-hidden /> : <ChatsCircle size={15} aria-hidden />}
                    {copy ? plural(n, "chat") : "Copy " + plural(n, "chat")}
                  </button> : <span className="t3-none">No chats</span>}
                </div>;
              })}
            </div>
            {projects.some(p => count(p) > 0) && <p className="t3-guide">
              <ChatsCircle size={17} weight="duotone" aria-hidden />
              <span>Open a project and select <strong>Work</strong> to find its chats. Reply to start a new chat with that history.
                Synced projects can share chat text across your devices.</span>
            </p>}
          </section>}
          {hasDevice && <section aria-labelledby={headingId + "prefs"}>
            <div className="t3-section"><h3 id={headingId + "prefs"}>{portable ? "Preferences from file" : "Preferences"}</h3></div>
            <div className="t3-prefs">
              {nextFont != null && <Preference icon={<Terminal size={18} aria-hidden />} title="Terminal text size"
                change={[fontSize + " px", nextFont + " px"]} checked={font} onChange={setFont} />}
              {searchEngine && nextSearch != null && <Preference icon={<Globe size={18} aria-hidden />} title="Browser search"
                change={[engineName(searchEngine), engineName(nextSearch)]} checked={search} onChange={setSearch} />}
              {!!favorites.length && <Preference icon={<Star size={18} aria-hidden />} title="Add to account favorites"
                note={favoriteNames} checked={stars} onChange={setStars} />}
            </div>
          </section>}
          {review.warnings.map(warning => <Banner key={warning} model={{ id: "t3-import-" + warning, tone: "warning", report: false, title: warning }} />)}
          <details className="t3-portable" open={empty || undefined}>
            <summary><Monitor size={16} aria-hidden /> Preferences from another computer <CaretRight size={13} aria-hidden /></summary>
            <p>Save the terminal size, search engine and favorite models from the other computer. Open that file here to choose what to use.</p>
            <div>
              {!portable && Object.values(review.preferences).some(Boolean) && <NoticeButton tone="accent" action={{
                label: "Save file", variant: "secondary", disabled: choosing, onClick: () => void file("savePreferences"),
              }} />}
              <NoticeButton tone="accent" action={{ label: "Open file…", variant: "secondary", disabled: choosing, onClick: () => void file("pickPreferences") }} />
              {portable && <NoticeButton tone="accent" action={{
                label: "Use local preferences", variant: "secondary", disabled: choosing, onClick: () => { choosePreferences(); setFileStatus(""); },
              }} />}
            </div>
            <p role="status">{fileStatus}</p>
          </details>
        </>}
      </div>
    </Dialog>
  );
}
