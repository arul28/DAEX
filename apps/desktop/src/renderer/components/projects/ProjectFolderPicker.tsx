import { ArrowLeft, ArrowUp, CaretRight, FolderSimple, House } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import type { ProjectBrowseResult } from "../../../shared/types";
import { Dialog } from "../ui/dialog";
import { MiddleTruncatedPath, welcomeDisplayPath } from "./projectPathText";

export type ProjectFolderPickerProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  machineName: string;
  targetId: string | null;
  initialPath: string;
  childFolderName?: string | null;
  onSelect: (selectedPath: string) => void;
};

export function ProjectFolderPicker(props: ProjectFolderPickerProps): React.ReactElement {
  return <Dialog open={props.open} onOpenChange={props.onOpenChange} title="Choose a folder" size="md" layer="nestedDialog">
    {props.open && <Browser key={props.targetId ?? ""} {...props} />}
  </Dialog>;
}

function Browser({ machineName, targetId, initialPath, childFolderName, onSelect, onOpenChange }: ProjectFolderPickerProps) {
  const [path, setPath] = useState(initialPath || "~");
  const [query, setQuery] = useState({ partialPath: path, cwd: null as string | null });
  const [page, setPage] = useState<ProjectBrowseResult | null>(null);
  const [history, setHistory] = useState<string[]>([]);
  const [error, setError] = useState(false);
  const [index, setIndex] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const inputRevisionRef = useRef(0);
  const current = page?.directoryPath ?? "";
  const separator = current.includes("\\") ? "\\" : "/";
  const root = current.match(/^(?:[a-z]:[\\/]|\\\\[^\\]+\\[^\\]+\\?|\/)/i)?.[0] ?? "";
  const parts = current.slice(root.length).split(/[\\/]/).filter(Boolean);
  const selected = page?.exactDirectoryPath;
  const preview = selected && childFolderName ? selected.replace(/[\\/]+$/, "") + separator + childFolderName : selected;
  useEffect(() => {
    const browseFolders = window.ade?.projects?.browseFolders;
    if (!browseFolders) {
      setPage(null);
      setError(true);
      return;
    }
    let stale = false;
    const requestRevision = inputRevisionRef.current;
    setIndex(0);
    setPage(null);
    setError(false);
    void browseFolders({ ...query, limit: 250 }, targetId).then((answer) => {
      if (stale) return;
      setPage(answer);
      if (answer.exactDirectoryPath && inputRevisionRef.current === requestRevision) {
        setPath(answer.exactDirectoryPath);
      }
    }, () => { if (!stale) setError(true); });
    return () => { stale = true; };
  }, [query, targetId]);

  const go = (next: string, back = false) => {
    if (back) setHistory(history.slice(0, -1));
    else if (current && current !== next) setHistory([...history, current]);
    inputRevisionRef.current += 1;
    setPath(next);
    setQuery({ partialPath: next, cwd: current || null });
  };
  const changed = path !== (selected ?? query.partialPath);
  return (
    <div className="flex min-w-0 flex-col gap-3 text-xs">
      <span className="kit-eyebrow truncate">{machineName}</span>
      <div className="flex items-center gap-1">
        <button type="button" className="kit-icon-btn" disabled={!history.length} aria-label="Back" title="Back" onClick={() => go(history[history.length - 1]!, true)}><ArrowLeft size={15} /></button>
        <button type="button" className="kit-icon-btn" aria-label="Home" title="Home" onClick={() => go("~")}><House size={15} /></button>
        <button type="button" className="kit-icon-btn" aria-label="Parent folder" title="Parent folder" disabled={!page?.parentPath} onClick={() => go(page!.parentPath!)}><ArrowUp size={15} /></button>
        <input aria-label="Folder path" className="kit-input min-w-0 flex-1 font-mono" value={path}
          onChange={(e) => {
            inputRevisionRef.current += 1;
            setPath(e.target.value);
          }} aria-invalid={error || undefined}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === "Enter") { e.preventDefault(); go(path); }
            if (e.key === "ArrowDown") { e.preventDefault(); list.current?.querySelector("button")?.focus(); }
          }} />
        <button type="button" className="kit-btn" disabled={!path.trim()} onClick={() => go(path)}>Go</button>
      </div>
      <nav aria-label="Folder hierarchy" className="flex min-w-0 items-center overflow-x-auto">
        {root && [root, ...parts].map((part, i) => <button key={i} className="kit-btn kit-btn-ghost shrink-0" data-size="sm"
          type="button" aria-current={i === parts.length ? "location" : undefined}
          onClick={() => go(root + parts.slice(0, i).join(separator))}>{i > 0 && <CaretRight size={12} />}{part}</button>)}
      </nav>
      <div ref={list} className="kit-panel overflow-y-auto p-1" style={{ height: "min(30vh, 260px)" }} onKeyDown={(e) => {
        if (!page?.entries.length) return;
        const end = page.entries.length - 1;
        const next = ({ Home: 0, End: end, ArrowDown: Math.min(index + 1, end), ArrowUp: Math.max(index - 1, 0) } as Record<string, number>)[e.key];
        if (next == null) return;
        e.preventDefault();
        setIndex(next);
        list.current?.querySelectorAll("button")[next]?.focus();
      }}>
        {page?.entries.map((entry, i) => (
          <button type="button" key={entry.fullPath} className="kit-row flex min-h-8 w-full items-center gap-2 px-2 text-left"
            tabIndex={i === index ? 0 : -1} onFocus={() => setIndex(i)} onClick={() => go(entry.fullPath)}>
            <FolderSimple size={15} /><span className="min-w-0 flex-1 truncate">{entry.name}</span>
            {entry.isGitRepo && <span className="kit-tag">Git</span>}<CaretRight size={12} />
          </button>
        ))}
        {!page?.entries.length && <p role="status" className="p-3 text-[color:var(--kit-text-2)]">
          {error ? "Folder unavailable. Check the path and permissions." : !page ? "Reading folders..." : selected ? "Empty folder" : "No matching folders"}
        </p>}
      </div>
      {preview && !changed && <div className="flex min-w-0 items-center gap-2 font-mono" aria-live="polite">
        <MiddleTruncatedPath path={welcomeDisplayPath(preview)} title={preview} />
      </div>}
      {preview && /[\\/](OneDrive|Dropbox|iCloud Drive|Google Drive)/i.test(preview) && <p>File syncing may interrupt Git operations in this folder.</p>}
      <div className="flex justify-end gap-2">
        <button type="button" className="kit-btn kit-btn-ghost" onClick={() => onOpenChange(false)}>Cancel</button>
        <button type="button" className="kit-btn kit-btn-primary" disabled={!selected || changed}
          onClick={() => { if (selected) { onSelect(selected); onOpenChange(false); } }}>Use this folder</button>
      </div>
    </div>
  );
}
