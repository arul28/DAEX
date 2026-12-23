import { ArrowLeft, ArrowUp, CaretRight, FolderSimple, House } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import type { ProjectBrowseResult } from "../../../shared/types";
import { Dialog } from "../ui/dialog";
import { Banner } from "../ui/notice";
import { MiddleTruncatedPath, welcomeDisplayPath } from "./projectPathText";
import "./projectFlow.css";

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
  return (
    <Dialog
      open={props.open}
      onOpenChange={props.onOpenChange}
      title="Choose a folder"
      description={props.machineName}
      size="md"
      layer="nestedDialog"
      material="none"
      panelClassName="ade-project-panel ade-project-flow"
      container={typeof document !== "undefined" ? document.body : undefined}
    >
      {props.open && <Browser key={props.targetId ?? ""} {...props} />}
    </Dialog>
  );
}

/** The separator leads the highlighted part: a truncated path drops the one at its end. */
function splitHighlightedTail(displayPath: string, childFolderName?: string | null): {
  prefix: string;
  highlighted: string;
} {
  const cleanChild = childFolderName?.trim();
  if (cleanChild) {
    const trimmed = displayPath.replace(/[\\/]+$/, "");
    const sep = trimmed.includes("\\") ? "\\" : "/";
    return { prefix: trimmed, highlighted: `${sep}${cleanChild}` };
  }
  const trimmed = displayPath.replace(/[\\/]+$/, "");
  const cut = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (cut >= 0 && cut < trimmed.length - 1) {
    return { prefix: trimmed.slice(0, cut), highlighted: trimmed.slice(cut) };
  }
  return { prefix: "", highlighted: displayPath };
}

function Browser({ targetId, initialPath, childFolderName, onSelect, onOpenChange }: ProjectFolderPickerProps) {
  const [path, setPath] = useState(initialPath || "~");
  const [query, setQuery] = useState({ partialPath: path, cwd: null as string | null });
  const [page, setPage] = useState<ProjectBrowseResult | null>(null);
  const [history, setHistory] = useState<string[]>([]);
  const [error, setError] = useState(false);
  const [index, setIndex] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const inputRevisionRef = useRef(0);
  const current = page?.directoryPath ?? "";
  // Read here, not in the click handler: the React Compiler reads a handler's `page!.x` during render, when page can be null.
  const parentPath = page?.parentPath ?? null;
  const separator = current.includes("\\") ? "\\" : "/";
  const root = current.match(/^(?:[a-z]:[\\/]|\\\\[^\\]+\\[^\\]+\\?|\/)/i)?.[0] ?? "";
  const parts = current.slice(root.length).split(/[\\/]/).filter(Boolean);
  const selected = page?.exactDirectoryPath;
  const preview = selected && childFolderName
    ? selected.replace(/[\\/]+$/, "") + separator + childFolderName
    : selected;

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
    }, () => {
      if (!stale) setError(true);
    });
    return () => {
      stale = true;
    };
  }, [query, targetId]);

  const go = (next: string, back = false) => {
    if (back) setHistory(history.slice(0, -1));
    else if (current && current !== next) setHistory([...history, current]);
    inputRevisionRef.current += 1;
    setPath(next);
    setQuery({ partialPath: next, cwd: current || null });
  };

  const changed = path !== (selected ?? query.partialPath);
  const displaySelected = selected ? welcomeDisplayPath(selected) : "";
  const footerParts = selected ? splitHighlightedTail(displaySelected, childFolderName) : null;
  const canConfirm = Boolean(selected && !changed);

  return (
    <div className="flex min-w-0 flex-col gap-3 pb-3 text-xs">
      {/* Path controls + direct input */}
      <div className="flex items-center gap-1.5">
        <button
          type="button"
          className="kit-icon-btn"
          disabled={!history.length}
          aria-label="Back"
          title="Back"
          onClick={() => go(history[history.length - 1]!, true)}
        >
          <ArrowLeft size={14} aria-hidden />
        </button>
        <button
          type="button"
          className="kit-icon-btn"
          aria-label="Home"
          title="Home"
          onClick={() => go("~")}
        >
          <House size={14} aria-hidden />
        </button>
        <button
          type="button"
          className="kit-icon-btn"
          aria-label="Parent folder"
          title="Parent folder"
          disabled={!parentPath}
          onClick={() => { if (parentPath) go(parentPath); }}
        >
          <ArrowUp size={14} aria-hidden />
        </button>
        <input
          aria-label="Folder path"
          className="kit-input min-w-0 flex-1 font-mono"
          style={{
            height: 32,
            borderRadius: 9,
            borderColor: "var(--project-edge, var(--kit-card-edge))",
            background: "var(--project-inset, var(--kit-hover))",
          }}
          value={path}
          onChange={(e) => {
            inputRevisionRef.current += 1;
            setPath(e.target.value);
          }}
          aria-invalid={error || undefined}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === "Enter") {
              e.preventDefault();
              go(path);
            }
            if (e.key === "ArrowDown") {
              e.preventDefault();
              list.current?.querySelector("button")?.focus();
            }
          }}
        />
        <button
          type="button"
          className="kit-btn"
          data-size="sm"
          style={{ height: 32, borderRadius: 9 }}
          disabled={!path.trim()}
          onClick={() => go(path)}
        >
          Go
        </button>
      </div>

      {/* Clickable breadcrumb path header */}
      {root ? (
        <nav
          aria-label="Folder hierarchy"
          className="flex min-w-0 items-center gap-0.5 overflow-x-auto rounded-[10px] px-2 py-1"
          style={{
            background: "var(--project-inset, var(--kit-panel-bg))",
            border: "1px solid var(--project-edge, var(--kit-panel-edge))",
          }}
        >
          {[root, ...parts].map((part, i) => {
            const isCurrent = i === parts.length;
            return (
              <span key={`${i}:${part}`} className="inline-flex shrink-0 items-center gap-0.5">
                {i > 0 ? <CaretRight size={11} style={{ color: "var(--kit-text-3)" }} aria-hidden /> : null}
                <button
                  type="button"
                  className="kit-btn kit-btn-ghost shrink-0"
                  data-size="sm"
                  style={{
                    height: 24,
                    paddingInline: 6,
                    fontSize: 11.5,
                    fontWeight: isCurrent ? 600 : 400,
                    color: isCurrent ? "var(--color-fg)" : "var(--kit-text-2)",
                  }}
                  aria-current={isCurrent ? "location" : undefined}
                  onClick={() => go(root + parts.slice(0, i).join(separator))}
                >
                  {part}
                </button>
              </span>
            );
          })}
        </nav>
      ) : null}

      {/* 34px directory rows with 12% accent fill on selected row and Git tag */}
      <div
        ref={list}
        role="listbox"
        aria-label="Folders"
        className="overflow-y-auto rounded-[12px] p-1"
        style={{
          height: "min(32vh, 272px)",
          background: "var(--project-inset, var(--kit-panel-bg))",
          border: "1px solid var(--project-edge, var(--kit-panel-edge))",
        }}
        onKeyDown={(e) => {
          if (!page?.entries.length) return;
          const end = page.entries.length - 1;
          const next = ({
            Home: 0,
            End: end,
            ArrowDown: Math.min(index + 1, end),
            ArrowUp: Math.max(index - 1, 0),
          } as Record<string, number>)[e.key];
          if (next == null) return;
          e.preventDefault();
          setIndex(next);
          list.current?.querySelectorAll("button")[next]?.focus();
        }}
      >
        {page?.entries.map((entry, i) => {
          const isSelected = i === index;
          return (
            <button
              type="button"
              role="option"
              aria-selected={isSelected}
              key={entry.fullPath}
              className="kit-row flex w-full items-center gap-2.5 px-2.5 text-left"
              style={{
                minHeight: 34,
                height: 34,
                borderRadius: 8,
                background: isSelected
                  ? "color-mix(in srgb, var(--project-accent, var(--color-accent)) 12%, transparent)"
                  : undefined,
                boxShadow: isSelected
                  ? "inset 0 0 0 1px color-mix(in srgb, var(--project-accent, var(--color-accent)) 32%, transparent)"
                  : undefined,
              }}
              tabIndex={isSelected ? 0 : -1}
              onFocus={() => setIndex(i)}
              onMouseEnter={() => setIndex(i)}
              onClick={() => go(entry.fullPath)}
            >
              <FolderSimple
                size={15}
                weight={isSelected ? "fill" : "regular"}
                style={{ color: isSelected ? "var(--project-accent, var(--color-accent))" : "var(--kit-text-2)" }}
                aria-hidden
              />
              <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-fg">
                {entry.name}
              </span>
              {entry.isGitRepo ? <span className="kit-tag">Git</span> : null}
              <CaretRight size={12} style={{ color: "var(--kit-text-3)" }} aria-hidden />
            </button>
          );
        })}
        {error ? (
          <Banner
            layout="inline"
            model={{
              id: "project-folder-unavailable",
              tone: "warning",
              title: "Folder unavailable",
              detail: "Check the path and permissions.",
              report: false,
            }}
          />
        ) : !page?.entries.length ? (
          <p role="status" className="p-3 text-[12px]" style={{ color: "var(--kit-text-2)" }}>
            {!page ? "Reading folders..." : selected ? "Empty folder" : "No matching folders"}
          </p>
        ) : null}
      </div>

      {preview && /[\\/](OneDrive|Dropbox|iCloud Drive|Google Drive)/i.test(preview) ? (
        <Banner
          layout="inline"
          model={{
            id: "project-folder-file-sync",
            tone: "warning",
            title: "File syncing may interrupt Git operations in this folder.",
            report: false,
          }}
        />
      ) : null}

      {/* Footer: final path with folder name highlighted in accent + actions */}
      <div
        className="flex flex-wrap items-center justify-between gap-3 pt-2"
        style={{ borderTop: "1px solid var(--project-edge, var(--kit-rule))" }}
      >
        <div className="flex min-w-0 flex-1 items-center gap-1.5 font-mono text-[11.5px]" aria-live="polite">
          {preview && !changed && footerParts ? (
            <span className="inline-flex min-w-0 max-w-full items-baseline truncate" title={preview}>
              {footerParts.prefix ? (
                <span className="min-w-0 truncate" style={{ color: "var(--kit-text-2)" }}>
                  <MiddleTruncatedPath path={footerParts.prefix} title={preview} />
                </span>
              ) : null}
              <span
                className="shrink-0 font-semibold"
                style={{ color: "var(--color-accent)" }}
              >
                {footerParts.highlighted}
              </span>
            </span>
          ) : (
            <span className="truncate" style={{ color: "var(--kit-text-3)" }}>
              {changed ? "Press Go or Return to open this path." : "Select a folder"}
            </span>
          )}
        </div>

        <div className="ade-project-actions flex shrink-0 items-center gap-2">
          <button
            type="button"
            className="kit-btn kit-btn-ghost"
            onClick={() => onOpenChange(false)}
          >
            Cancel
          </button>
          <button
            type="button"
            className="kit-btn ade-project-primary"
            style={{
              height: 36,
              borderRadius: 10,
              borderColor: "transparent",
              background: canConfirm
                ? "var(--project-accent, var(--color-accent))"
                : "color-mix(in srgb, var(--project-accent, var(--color-accent)) 28%, transparent)",
              color: canConfirm
                ? "var(--project-on-accent, var(--color-bg))"
                : "var(--kit-text-2)",
              fontWeight: 600,
            }}
            disabled={!canConfirm}
            onClick={() => {
              if (selected) {
                onSelect(selected);
                onOpenChange(false);
              }
            }}
          >
            Use this folder
          </button>
        </div>
      </div>
    </div>
  );
}
