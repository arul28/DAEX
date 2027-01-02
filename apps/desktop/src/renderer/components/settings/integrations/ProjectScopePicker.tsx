/**
 * Shared "Projects" (`ProjectsScope`) picker for connected apps and MCP servers:
 * - Uses `ScopeMenuShell` (three-way `.kit-seg` All | Only | All but)
 * - Lists account projects (with current project first & marked) and becomes
 *   searchable automatically for long project lists
 * - Explicit mode switches: moving to `Only` or `All but` never preselects or
 *   pre-excludes every project, and ticking the last project in `Only` never
 *   infers future-project opt-in
 * - Refuses empty `Only` (unless personal chats are enabled) and enforces the
 *   128-project `normalizeProjectsScope` cap without silent truncation
 * - Preserves hidden `personalChats` (including `personalChats: false`) when
 *   editing non-`Only` scopes with `hidePersonalChats`, and never widens
 *   `personalChats` when moving to `Only`
 * - Preserves removed/unknown project keys as "Removed project" with Remove
 * - A null `value` is a choice still to make: nothing is ticked or selected
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { ChatCircle, Check, FolderSimple } from "@phosphor-icons/react";
import {
  MAX_PROJECTS_IN_LIST,
  formatProjectsLabel,
  normalizeProjectScopeKey,
  normalizeProjectsScope,
  projectsScopeAllowsPersonalChats,
  type ProjectScopeOption,
  type ProjectsScope,
  type ProjectsScopeMode,
} from "../../../../shared/whereScope";
import { ScopeMenuShell } from "./ScopePickerShared";

const PROJECT_MODES = [
  ["all", "All"],
  ["only", "Only"],
  ["except", "All but"],
] as const;

const SEARCH_THRESHOLD = 8;

type PreparedProject = {
  option: ProjectScopeOption;
  canonicalKey: string;
  keys: readonly string[];
  nameLower: string;
  subtitleLower: string;
  searchText: string;
  duplicateName: boolean;
};

function dedupeProjectKeys(list: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of list) {
    const key = normalizeProjectScopeKey(raw);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    result.push(key);
  }
  return result;
}

function formatRemovedProjectTitle(key: string): string {
  return key.replace(/^(repo|local):/i, "");
}

export function ProjectScopePicker({
  value,
  projects,
  loading = false,
  error,
  disabled,
  inDialog = false,
  hidePersonalChats = false,
  onChange,
}: {
  value: ProjectsScope | null;
  projects: readonly ProjectScopeOption[];
  loading?: boolean;
  error?: string | null;
  disabled?: boolean;
  inDialog?: boolean;
  hidePersonalChats?: boolean;
  onChange: (next: ProjectsScope) => void;
}) {
  const savedNormalized = useMemo(
    () => (value === null ? null : normalizeProjectsScope(value)),
    [value],
  );
  const [open, setOpen] = useState(false);
  const [draftMode, setDraftMode] = useState<ProjectsScopeMode | null>(savedNormalized?.mode ?? null);
  const [draftProjects, setDraftProjects] = useState<string[]>(savedNormalized?.projects ?? []);
  const [draftPersonal, setDraftPersonal] = useState<boolean>(
    savedNormalized ? projectsScopeAllowsPersonalChats(savedNormalized) : false,
  );
  const [query, setQuery] = useState("");
  const [limitError, setLimitError] = useState<string | null>(null);
  const chipRef = useRef<HTMLButtonElement | null>(null);

  const effectivePersonal = hidePersonalChats ? false : draftPersonal;
  const label = loading && projects.length === 0
    ? "Loading…"
    : savedNormalized === null
      ? "Choose projects"
      : formatProjectsLabel(
          hidePersonalChats
            ? { ...savedNormalized, personalChats: savedNormalized.mode !== "only" }
            : savedNormalized,
          projects,
        );

  useEffect(() => {
    if (!open) {
      setDraftMode(savedNormalized?.mode ?? null);
      setDraftProjects(savedNormalized?.projects ?? []);
      setDraftPersonal(savedNormalized ? projectsScopeAllowsPersonalChats(savedNormalized) : false);
      setQuery("");
      setLimitError(null);
    }
  }, [open, savedNormalized]);

  const preparedProjects = useMemo<PreparedProject[]>(() => {
    const nameCounts = new Map<string, number>();
    for (const proj of projects) {
      const lower = proj.name.trim().toLowerCase();
      nameCounts.set(lower, (nameCounts.get(lower) ?? 0) + 1);
    }
    return projects.map((option) => {
      const canonicalKey = normalizeProjectScopeKey(option.key);
      const aliasKeys = (option.aliases ?? [])
        .map((alias) => normalizeProjectScopeKey(alias))
        .filter(Boolean);
      const keys = canonicalKey ? [canonicalKey, ...aliasKeys] : aliasKeys;
      const nameLower = option.name.toLowerCase();
      const subtitleLower = (option.subtitle ?? "").toLowerCase();
      const aliasText = aliasKeys.map((alias) => formatRemovedProjectTitle(alias)).join(" ");
      return {
        option,
        canonicalKey,
        keys,
        nameLower,
        subtitleLower,
        searchText: `${nameLower} ${subtitleLower} ${aliasText}`.trim(),
        duplicateName: (nameCounts.get(option.name.trim().toLowerCase()) ?? 0) > 1,
      };
    });
  }, [projects]);

  const knownProjectKeySet = useMemo(() => {
    const set = new Set<string>();
    for (const item of preparedProjects) {
      for (const key of item.keys) set.add(key);
    }
    return set;
  }, [preparedProjects]);

  const draftProjectSet = useMemo(() => new Set(dedupeProjectKeys(draftProjects)), [draftProjects]);

  // Never show "Removed project" while the project list is loading or unavailable.
  const removedKeys = useMemo(
    () => (loading || error ? [] : draftProjects.filter((key) => !knownProjectKeySet.has(normalizeProjectScopeKey(key)))),
    [draftProjects, error, knownProjectKeySet, loading],
  );

  const showSearch = projects.length >= SEARCH_THRESHOLD;
  const trimmedQuery = query.trim().toLowerCase();

  const visibleProjects = useMemo(() => {
    if (!trimmedQuery) return preparedProjects;
    return preparedProjects.filter((item) => item.searchText.includes(trimmedQuery));
  }, [preparedProjects, trimmedQuery]);

  const visibleRemovedKeys = useMemo(() => {
    if (!trimmedQuery) return removedKeys;
    return removedKeys.filter(
      (key) => "removed project".includes(trimmedQuery) || formatRemovedProjectTitle(key).toLowerCase().includes(trimmedQuery),
    );
  }, [removedKeys, trimmedQuery]);

  const matchedKnownCount = useMemo(
    () => preparedProjects.reduce((count, item) => count + (item.keys.some((key) => draftProjectSet.has(key)) ? 1 : 0), 0),
    [draftProjectSet, preparedProjects],
  );
  const listedCount = matchedKnownCount + removedKeys.length;

  const resolvePersonalChats = (nextMode: ProjectsScopeMode, explicitPersonal: boolean): boolean => {
    if (!hidePersonalChats) return explicitPersonal;
    if (!savedNormalized) return nextMode !== "only";
    const savedPersonal = projectsScopeAllowsPersonalChats(savedNormalized);
    if (nextMode === "only") {
      // Never widen personalChats when moving into `only`. Preserve an existing
      // hidden value only while editing a scope that is already in `only`.
      return savedNormalized.mode === "only" ? savedPersonal : false;
    }
    // Preserve hidden `personalChats` (including `false`) while editing `all`/`except`.
    return savedNormalized.mode !== "only" ? savedPersonal : true;
  };

  const nextPersonalForNonOnly = (): boolean => {
    if (savedNormalized && savedNormalized.mode !== "only") {
      return draftMode === "only" || draftMode === null
        ? projectsScopeAllowsPersonalChats(savedNormalized)
        : draftPersonal;
    }
    return true;
  };

  const commit = (mode: ProjectsScopeMode, list: readonly string[], personal: boolean): boolean => {
    const deduped = mode === "all" ? [] : dedupeProjectKeys(list);
    const allowPersonal = resolvePersonalChats(mode, personal);
    if (mode === "only" && deduped.length === 0 && (hidePersonalChats || !allowPersonal)) {
      return false;
    }
    if (mode === "except" && deduped.length === 0) {
      return false;
    }
    if ((mode === "only" || mode === "except") && deduped.length > MAX_PROJECTS_IN_LIST) {
      setLimitError(
        mode === "only"
          ? `Up to ${MAX_PROJECTS_IN_LIST} projects can be listed in Only. Use All or All but instead.`
          : `Up to ${MAX_PROJECTS_IN_LIST} projects can be left out in All but. Use Only instead.`,
      );
      return false;
    }
    setLimitError(null);
    onChange({
      mode,
      projects: mode === "all" ? [] : deduped,
      personalChats: allowPersonal,
    });
    return true;
  };

  const isTicked = (item: PreparedProject): boolean => {
    // Still to choose: nothing looks selected before a choice is saved.
    if (draftMode === null) return false;
    if (draftMode === "all") return true;
    if (savedNormalized === null && draftMode === "except" && draftProjects.length === 0) return false;
    const hit = item.keys.some((key) => draftProjectSet.has(key));
    return draftMode === "only" ? hit : !hit;
  };

  const switchMode = (nextMode: ProjectsScopeMode) => {
    if (disabled) return;
    if (nextMode === draftMode && savedNormalized !== null) return;
    setLimitError(null);

    if (nextMode === "all") {
      const nextPersonal = nextPersonalForNonOnly();
      const resolvedPersonal = resolvePersonalChats("all", nextPersonal);
      setDraftMode("all");
      setDraftProjects([]);
      setDraftPersonal(resolvedPersonal);
      if (
        savedNormalized?.mode === "all"
        && projectsScopeAllowsPersonalChats(savedNormalized) === resolvedPersonal
      ) {
        return;
      }
      commit("all", [], nextPersonal);
      return;
    }

    if (nextMode === "only") {
      // Returning to an already-saved `only` scope after previewing another
      // uncommitted mode restores the saved selection cleanly.
      if (savedNormalized?.mode === "only") {
        setDraftMode("only");
        setDraftProjects(savedNormalized.projects);
        setDraftPersonal(projectsScopeAllowsPersonalChats(savedNormalized));
        return;
      }
      // Explicit `only` mode: never preselect every project and never commit
      // prematurely or widen personal chats before the user ticks a selection.
      setDraftMode("only");
      setDraftProjects([]);
      setDraftPersonal(false);
      return;
    }

    // `except`: restore an already-saved `except` list, or enter an explicit
    // draft waiting for the user to untick a project to leave out.
    if (savedNormalized?.mode === "except") {
      setDraftMode("except");
      setDraftProjects(savedNormalized.projects);
      setDraftPersonal(projectsScopeAllowsPersonalChats(savedNormalized));
      return;
    }
    const nextPersonal = nextPersonalForNonOnly();
    setDraftMode("except");
    setDraftProjects([]);
    setDraftPersonal(resolvePersonalChats("except", nextPersonal));
  };

  const toggleProject = (item: PreparedProject) => {
    if (disabled || !item.canonicalKey) return;
    const aliasSet = new Set(item.keys);

    if (draftMode === null) {
      const next = [item.canonicalKey];
      setDraftMode("only");
      setDraftProjects(next);
      setDraftPersonal(false);
      commit("only", next, false);
      return;
    }

    if (draftMode === "all") {
      const next = [item.canonicalKey];
      setDraftMode("except");
      setDraftProjects(next);
      commit("except", next, draftPersonal);
      return;
    }

    const alreadyListed = draftProjects.some((key) => aliasSet.has(normalizeProjectScopeKey(key)));
    const next = alreadyListed
      ? draftProjects.filter((key) => !aliasSet.has(normalizeProjectScopeKey(key)))
      : dedupeProjectKeys([...draftProjects, item.canonicalKey]);

    if (!alreadyListed && next.length > MAX_PROJECTS_IN_LIST) {
      setLimitError(
        draftMode === "only"
          ? `Up to ${MAX_PROJECTS_IN_LIST} projects can be listed in Only. Use All or All but instead.`
          : `Up to ${MAX_PROJECTS_IN_LIST} projects can be left out in All but. Use Only instead.`,
      );
      return;
    }

    setLimitError(null);

    if (draftMode === "except" && next.length === 0) {
      setDraftMode("all");
      setDraftProjects([]);
      commit("all", [], draftPersonal);
      return;
    }

    setDraftProjects(next);
    if (draftMode === "except") {
      commit("except", next, draftPersonal);
    } else if (next.length > 0 || effectivePersonal) {
      // Staying in `only` even when the last project is ticked keeps future
      // projects opted out until the user explicitly chooses `All` or `All but`.
      commit("only", next, draftPersonal);
    }
  };

  const togglePersonal = () => {
    if (disabled || hidePersonalChats) return;
    setLimitError(null);

    if (draftMode === null) {
      setDraftMode("only");
      setDraftProjects([]);
      setDraftPersonal(true);
      commit("only", [], true);
      return;
    }

    const next = !draftPersonal;
    setDraftPersonal(next);
    if (draftMode === "all") {
      commit("all", [], next);
    } else if (draftMode === "except") {
      if (draftProjects.length > 0) commit("except", draftProjects, next);
    } else if (draftProjects.length > 0 || next) {
      commit("only", draftProjects, next);
    }
  };

  const removeUnknown = (key: string) => {
    if (disabled) return;
    setLimitError(null);
    const target = normalizeProjectScopeKey(key);
    const next = draftProjects.filter((entry) => normalizeProjectScopeKey(entry) !== target);
    if (draftMode === "except" && next.length === 0) {
      setDraftMode("all");
      setDraftProjects([]);
      commit("all", [], draftPersonal);
      return;
    }
    setDraftProjects(next);
    if (draftMode === "except") commit("except", next, draftPersonal);
    else if (draftMode === "only" && (next.length > 0 || effectivePersonal)) commit("only", next, draftPersonal);
  };

  const emptyOnly = draftMode === "only" && draftProjects.length === 0 && !effectivePersonal;
  const emptyExcept = draftMode === "except" && draftProjects.length === 0;

  const modeSummary = (() => {
    if (draftMode === null) return "Choose which projects get it";
    if (draftMode === "all") return "All current & future projects";
    if (draftMode === "only") {
      if (listedCount === 0 && effectivePersonal) return "Personal chats only · new ones excluded";
      if (listedCount === 0) return "New projects won't get it";
      return `${listedCount} selected · new ones excluded`;
    }
    if (listedCount === 0) return "New projects get it";
    return `${listedCount} left out · new ones included`;
  })();

  const footerKind = error
    ? "error"
    : limitError
      ? "limit"
      : emptyOnly
        ? "empty-only"
        : emptyExcept
          ? "empty-except"
          : "none";

  return (
    <ScopeMenuShell
      open={open}
      onToggle={() => setOpen((prev) => !prev)}
      onClose={() => setOpen(false)}
      chipRef={chipRef}
      icon={<FolderSimple size={12} weight="bold" aria-hidden />}
      label={label}
      disabled={disabled || (loading && projects.length === 0)}
      busy={Boolean(disabled || (loading && projects.length === 0))}
      testId="projects-scope-trigger"
      menuAriaLabel="Projects that can use this connection"
      segmentAriaLabel="Project scope mode"
      modes={PROJECT_MODES}
      activeMode={draftMode}
      onSelectMode={switchMode}
      modeSummary={modeSummary}
      showSearch={showSearch}
      searchQuery={query}
      onSearchChange={setQuery}
      searchPlaceholder="Search projects…"
      searchAriaLabel="Search projects"
      inDialog={inDialog}
      remeasureKey={`${draftMode ?? "none"}:${visibleProjects.length}:${visibleRemovedKeys.length}:${footerKind}:${showSearch ? 1 : 0}`}
      removedKeys={visibleRemovedKeys}
      removedLabel="Removed project"
      removedAriaLabel="Remove missing project from scope"
      formatRemovedTitle={formatRemovedProjectTitle}
      onRemoveUnknown={removeUnknown}
      afterList={!hidePersonalChats ? (
        <>
          <hr className="kit-rule ade-scope-rule" />
          <button
            type="button"
            role="checkbox"
            aria-checked={draftPersonal}
            aria-disabled={disabled || undefined}
            className="ade-where-item"
            onClick={togglePersonal}
          >
            <span className="ade-where-check" data-checked={draftPersonal ? "true" : "false"} aria-hidden>
              {draftPersonal ? <Check size={10} weight="bold" /> : null}
            </span>
            <ChatCircle size={13} className="ade-scope-proj-icon" aria-hidden />
            <span className="ade-where-item-name">Personal chats &amp; Scouts</span>
          </button>
        </>
      ) : null}
      footer={error ? (
        <div className="ade-scope-footer-warn" role="status" aria-live="polite">
          <span>{error}</span>
        </div>
      ) : limitError ? (
        <div className="ade-scope-footer-warn" role="status" aria-live="polite">
          <span>{limitError}</span>
        </div>
      ) : emptyOnly ? (
        <div className="ade-scope-footer-warn" role="status" aria-live="polite">
          <span>{hidePersonalChats ? "Pick at least one project." : "Pick at least one project or personal chats."}</span>
        </div>
      ) : emptyExcept ? (
        <div className="ade-scope-footer-hint" role="status" aria-live="polite">
          <span>{savedNormalized === null ? "Pick a project to leave out." : "Untick any project to leave it out."}</span>
        </div>
      ) : null}
    >
      {projects.length === 0 ? (
        <div className="ade-scope-empty">{error ? "No projects loaded." : "No projects yet."}</div>
      ) : visibleProjects.length === 0 && visibleRemovedKeys.length === 0 ? (
        <div className="ade-scope-empty">
          <span>No matching projects.</span>
          {query ? (
            <button
              type="button"
              className="kit-btn kit-btn-ghost"
              data-size="xs"
              onClick={() => setQuery("")}
            >
              Clear
            </button>
          ) : null}
        </div>
      ) : (
        visibleProjects.map((item) => {
          const proj = item.option;
          const checked = isTicked(item);
          const showDetail = Boolean(proj.subtitle) && (
            item.duplicateName
            || (trimmedQuery.length > 0 && !item.nameLower.includes(trimmedQuery) && item.subtitleLower.includes(trimmedQuery))
          );
          return (
            <button
              key={proj.key}
              type="button"
              role="checkbox"
              aria-checked={checked}
              aria-disabled={disabled || undefined}
              className="ade-where-item"
              onClick={() => toggleProject(item)}
            >
              <span className="ade-where-check" data-checked={checked ? "true" : "false"} aria-hidden>
                {checked ? <Check size={10} weight="bold" /> : null}
              </span>
              <FolderSimple size={13} className="ade-scope-proj-icon" aria-hidden />
              {showDetail ? (
                <span className="ade-scope-item-text" title={proj.subtitle ?? proj.name}>
                  <span className="ade-where-item-name" data-ph-mask="">{proj.name}</span>
                  <span className="ade-scope-item-detail" data-ph-mask="">{proj.subtitle}</span>
                </span>
              ) : (
                <span className="ade-where-item-name" title={proj.subtitle ?? proj.name} data-ph-mask="">
                  {proj.name}
                </span>
              )}
              {proj.isCurrent ? <span className="ade-scope-sub">Open</span> : null}
            </button>
          );
        })
      )}
    </ScopeMenuShell>
  );
}
