import React, { useEffect, useRef, useState } from "react";
import type * as Monaco from "monaco-editor";
import { claimAppMenuCommands } from "../../../../lib/appMenuCommands";
import { findScopeOwnsTarget, isLiveFindScope, trackFindTargets } from "../../../../lib/findScope";
import { resolveLanguageId } from "../../filePresentation";
import { adeMonacoTheme, loadMonaco, observeMonacoContainerLayout } from "../../../../lib/monacoLoader";
import { applyMonacoTheme } from "../../../../theme/codeTheme";
import { useActiveResolvedTheme } from "../../../../theme/useActiveTheme";
import { subscribePendingReveals, takePendingReveal } from "../pendingReveals";
import { useFilesOpenProjectScopeKey } from "../filesOpenRequests";
import { useEditorSave } from "../EditorSaveProvider";
import type { EditorApi, ViewerProps } from "./types";
import { ViewerCrashBoundary } from "./ViewerCrashBoundary";
import { plainErrorText } from "../../../../lib/plainError";
import { BRAND } from "../../../../../shared/brand";

/**
 * The code/text editor: a Monaco instance bound to the shared model registry so
 * tab switches reuse models (instant, undo preserved). Enables the IDE feature
 * set (find/replace, multi-cursor, bracket matching, minimap, sticky scroll,
 * go-to-symbol) and owns its own Cmd+S (format-on-save + write + mark clean).
 */
export function CodeViewer({
  workspaceId,
  pathPin,
  tab,
  content,
  readOnly,
  theme,
  registry,
  onDirtyChange,
  onEdit,
  onRegisterEditorApi,
  onError,
}: ViewerProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const editorRef = useRef<Monaco.editor.IStandaloneCodeEditor | null>(null);
  const monacoRef = useRef<typeof Monaco | null>(null);
  const changeSubRef = useRef<Monaco.IDisposable | null>(null);
  const dirtyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // A failed editor load, its chunk included, goes to the viewer's error
  // boundary (a message and "Try again", which remounts this and loads the
  // editor again) instead of leaving a blank pane.
  const [loadError, setLoadError] = useState<{ error: unknown } | null>(null);
  const projectScopeKey = useFilesOpenProjectScopeKey();
  const saveEditor = useEditorSave();
  // Latest props for use inside long-lived Monaco callbacks.
  const ctxRef = useRef({ saveEditor, workspaceId, pathPin, content, projectScopeKey, tab, registry, onDirtyChange, onEdit, onRegisterEditorApi, onError, readOnly });
  ctxRef.current = { saveEditor, workspaceId, pathPin, content, projectScopeKey, tab, registry, onDirtyChange, onEdit, onRegisterEditorApi, onError, readOnly };

  // The editor paints with the active theme's own code colours. The stock
  // themes keep ADE's editor colours, so `adeMonacoTheme` still names those.
  const resolvedTheme = useActiveResolvedTheme();
  const resolvedThemeRef = useRef(resolvedTheme);
  resolvedThemeRef.current = resolvedTheme;

  const apiRef = useRef<EditorApi | null>(null);
  const registeredTabIdRef = useRef<string | null>(null);

  const save = useRef(async () => {
    const { saveEditor: write, workspaceId: ws, tab: t } = ctxRef.current;
    const editor = editorRef.current;
    const model = editor?.getModel();
    if (!editor || !model) return;
    if (ctxRef.current.readOnly) return;
    try {
      await editor.getAction("editor.action.formatDocument")?.run();
    } catch {
      // formatter may be unavailable for this language — save unformatted
    }
    // The editor may now display a different tab. Finish the requested save
    // only while the original model is still open in this same workbench.
    const current = ctxRef.current;
    if (current.saveEditor !== write || current.registry.current(t.id)?.model !== model
      || (current.tab.id === t.id && current.readOnly)) return;
    await write({ tabId: t.id, workspaceId: ws, path: t.path });
  }).current;

  const registerApiForActiveTab = useRef(() => {
    const api = apiRef.current;
    if (!api) return;
    const { tab: t, onRegisterEditorApi: register } = ctxRef.current;
    if (registeredTabIdRef.current && registeredTabIdRef.current !== t.id) {
      register?.(registeredTabIdRef.current, null);
    }
    register?.(t.id, api);
    registeredTabIdRef.current = t.id;
  }).current;

  // Create the editor once per mount.
  useEffect(() => {
    let disposed = false;
    let stopLayoutObserver: (() => void) | null = null;
    loadMonaco().then((monaco) => {
      if (disposed || !hostRef.current) return;
      const host = hostRef.current;
      monacoRef.current = monaco;
      const editor = monaco.editor.create(host, {
        value: "",
        language: "plaintext",
        automaticLayout: false,
        readOnly,
        theme: applyMonacoTheme(monaco, resolvedThemeRef.current, adeMonacoTheme(theme)),
        fontSize: 13,
        minimap: { enabled: true },
        stickyScroll: { enabled: true },
        bracketPairColorization: { enabled: true },
        renderWhitespace: "selection",
        smoothScrolling: true,
        scrollBeyondLastLine: false,
        tabSize: 2,
      });
      editorRef.current = editor;
      stopLayoutObserver = observeMonacoContainerLayout(host, editor);

      // Cmd/Ctrl+S → format + save on the focused editor.
      editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
        void save().catch((err) => {
          ctxRef.current.onError?.(plainErrorText(err, `${BRAND.NAME} couldn't save the file.`));
        });
      });

      const api: EditorApi = {
        save,
        format: async () => {
          try {
            await editor.getAction("editor.action.formatDocument")?.run();
          } catch {
            /* no formatter */
          }
        },
        revealLine: (line: number) => {
          editor.revealLineInCenter(line);
          editor.setPosition({ lineNumber: line, column: 1 });
          editor.focus();
        },
      };
      apiRef.current = api;
      registerApiForActiveTab();

      attachModel(monaco, editor);
    }).catch((error: unknown) => {
      if (!disposed) setLoadError({ error });
    });

    return () => {
      disposed = true;
      stopLayoutObserver?.();
      stopLayoutObserver = null;
      changeSubRef.current?.dispose();
      changeSubRef.current = null;
      if (dirtyTimerRef.current) clearTimeout(dirtyTimerRef.current);
      if (registeredTabIdRef.current) {
        ctxRef.current.onRegisterEditorApi?.(registeredTabIdRef.current, null);
        registeredTabIdRef.current = null;
      }
      apiRef.current = null;
      try {
        editorRef.current?.setModel(null);
        editorRef.current?.dispose();
      } catch {
        /* ignore */
      }
      editorRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // (Re)bind the model and re-register the editor API when the active tab changes.
  useEffect(() => {
    const monaco = monacoRef.current;
    const editor = editorRef.current;
    if (!monaco || !editor) return;
    attachModel(monaco, editor);
    registerApiForActiveTab();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.id, content.content, content.languageId, pathPin.kind]);

  // The same file clicked again: its model is already bound, so no bind will
  // pick the reveal up.
  useEffect(() => subscribePendingReveals((path, targetWorkspaceId, targetProjectScopeKey) => {
    const editor = editorRef.current;
    if (!editor || path !== ctxRef.current.tab.path) return;
    if (targetProjectScopeKey && ctxRef.current.projectScopeKey && targetProjectScopeKey !== ctxRef.current.projectScopeKey) return;
    if (targetWorkspaceId && targetWorkspaceId !== ctxRef.current.workspaceId) return;
    consumePendingReveal(path, ctxRef.current.workspaceId, ctxRef.current.projectScopeKey, editor);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }), []);

  /**
   * ⌘F while this editor is where the user is.
   *
   * `Edit ▸ Find…` is a native menu accelerator, and Electron consumes an
   * accelerator in the browser process *before* the renderer sees a keydown —
   * so Monaco's own ⌘F keybinding never fires on the packaged app. The menu
   * sends a `find` command down instead; claim it here and run the same action
   * Monaco would have, when the editor is on screen (not parked or inert) and
   * has Monaco's text focus or owns ⌘F under the shared rule (`lib/findScope`:
   * the innermost find scope around focus, or around the last press).
   */
  useEffect(() => {
    trackFindTargets();
    return claimAppMenuCommands((command) => {
      if (command !== "find") return false;
      const editor = editorRef.current;
      const host = hostRef.current;
      if (!editor || !isLiveFindScope(host)) return false;
      // Monaco's own text focus, or the shared rule (focus or last press).
      if (!editor.hasTextFocus() && !findScopeOwnsTarget(host)) return false;
      void editor.getAction("actions.find")?.run();
      return true;
    });
  }, []);

  // React to readOnly / theme without recreating the editor.
  useEffect(() => {
    editorRef.current?.updateOptions({ readOnly });
  }, [readOnly]);
  useEffect(() => {
    const monaco = monacoRef.current;
    if (!monaco) return;
    monaco.editor.setTheme(applyMonacoTheme(monaco, resolvedTheme, adeMonacoTheme(theme)));
  }, [theme, resolvedTheme]);

  function attachModel(monaco: typeof Monaco, editor: Monaco.editor.IStandaloneCodeEditor) {
    const { registry, tab, content, pathPin, workspaceId } = ctxRef.current;
    changeSubRef.current?.dispose();
    if (dirtyTimerRef.current) clearTimeout(dirtyTimerRef.current);
    const language = resolveLanguageId(tab.path, content.languageId);
    registry.refreshClean(monaco, tab.id, content.content, language, pathPin.kind);
    const model = registry.getOrCreate(monaco, tab.id, content.content, language, pathPin.kind);
    if (editor.getModel() !== model) {
      editor.setModel(model);
    }
    let lastDirty = registry.isDirty(tab.id);
    let baseline = registry.current(tab.id)?.baseVersionId;
    changeSubRef.current = model.onDidChangeContent((event) => {
      const entry = registry.current(tab.id);
      if (!entry || entry.refreshing || entry.model !== model) return;
      registry.noteEdit(tab.id, ctxRef.current.pathPin.kind, event.isUndoing || event.isRedoing);
      const { onDirtyChange: onDirty, onEdit: onEditCb } = ctxRef.current;
      onEditCb?.(tab.id); // first edit promotes a preview tab to permanent
      if (dirtyTimerRef.current) clearTimeout(dirtyTimerRef.current);
      const dirty = registry.isDirty(tab.id);
      // Publish transitions immediately. Only debounce subsequent draft snapshots.
      const saved = entry.baseVersionId;
      if (dirty !== lastDirty || saved !== baseline) {
        baseline = saved;
        lastDirty = dirty;
        onDirty?.(tab.id, dirty);
      } else {
        dirtyTimerRef.current = setTimeout(() => onDirty?.(tab.id, registry.isDirty(tab.id)), 120);
      }
    });
    // Jump to a line requested by the search overlay (one-shot).
    consumePendingReveal(tab.path, workspaceId, ctxRef.current.projectScopeKey, editor);
  }

  function consumePendingReveal(
    path: string,
    targetWorkspaceId: string | null | undefined,
    targetProjectScopeKey: string | null | undefined,
    editor: Monaco.editor.IStandaloneCodeEditor,
  ) {
    const reveal = takePendingReveal(path, targetWorkspaceId, targetProjectScopeKey);
    if (!reveal || reveal.line <= 0) return;
    requestAnimationFrame(() => {
      try {
        editor.revealLineInCenter(reveal.line);
        editor.setPosition({ lineNumber: reveal.line, column: reveal.column ?? 1 });
      } catch {
        /* model swapped out before reveal */
      }
    });
  }

  if (loadError) throw loadError.error;

  return <div ref={hostRef} className="h-full w-full min-h-0" data-testid="files-v2-code-editor" data-ade-find-scope="code-editor" />;
}

/**
 * The code editor inside another viewer's Source mode. A failure stays under
 * that viewer's mode switch, so the person can go back to the table or preview.
 */
export function SourceCodeViewer(props: ViewerProps) {
  return (
    <ViewerCrashBoundary resetKey={props.tab.id} title={props.tab.title} kind="code">
      <CodeViewer {...props} />
    </ViewerCrashBoundary>
  );
}
