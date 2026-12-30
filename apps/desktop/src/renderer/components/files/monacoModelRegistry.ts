import type * as Monaco from "monaco-editor";
import type { EditorSaveOrder } from "../../../shared/types/files";

type Entry = {
  model: Monaco.editor.ITextModel;
  languageId: string;
  /** No version is known clean while a write's outcome is uncertain. */
  baseVersionId: number | null;
  /** Disk text, including its original line endings, for a disconnected save. */
  baseText: string;
  // The same tab and model can survive a switch to another machine.
  localBase: boolean;
  localDraft?: boolean;
  localVersions: { first: number; last: number }[];
  /** Stopping automatic retries must not turn the next Save into a blind write. */
  pending?: { text: string; order: EditorSaveOrder };
  refreshing?: boolean;
};

// Monaco gives new edits increasing IDs and restores the original ID on
// undo/redo. Compress typing runs and forget old ranges conservatively.
const MAX_LOCAL_RANGES = 256;

function isLocalVersion(entry: Entry, version: number): boolean {
  return entry.localVersions.some(({ first, last }) => first <= version && version <= last);
}

function rememberLocalVersion(entry: Entry, version: number): void {
  const ranges = entry.localVersions;
  const tail = ranges.at(-1);
  if (tail && version === tail.last + 1) {
    tail.last = version;
  } else if (!isLocalVersion(entry, version)) {
    ranges.push({ first: version, last: version });
    if (ranges.length > MAX_LOCAL_RANGES) ranges.shift();
  }
}

/**
 * Per-workbench cache of Monaco text models keyed by tab model id
 * (`editorTabId(workspaceId, path)`).
 *
 * A model is created once per file and reused across tab switches, so switching
 * tabs is `editor.setModel(existing)` instead of dispose → recreate → re-tokenize.
 * That removes the per-switch cost behind the ">3 open files lag" report and
 * preserves each file's undo stack. The renderer keeps owning the
 * content-in-state contract; this registry only owns model *lifetime*.
 *
 * Callers must `dispose(modelKey)` when a tab closes everywhere and `disposeAll()`
 * on unmount, otherwise detached models leak.
 */
const DEFAULT_MAX_CLEAN_MODELS = 24;

export function createMonacoModelRegistry(options?: { maxCleanModels?: number }) {
  const maxCleanModels = Math.max(1, options?.maxCleanModels ?? DEFAULT_MAX_CLEAN_MODELS);
  const models = new Map<string, Entry>();

  const setLanguage = (monaco: typeof Monaco, entry: Entry, languageId: string): void => {
    if (entry.languageId !== languageId) {
      monaco.editor.setModelLanguage(entry.model, languageId);
      entry.languageId = languageId;
    }
  };

  const safeDispose = (model: Monaco.editor.ITextModel): void => {
    try {
      if (!model.isDisposed()) model.dispose();
    } catch {
      // already disposed / monaco torn down
    }
  };

  const isEntryDirty = (entry: Entry): boolean => (
    !entry.model.isDisposed() && entry.model.getAlternativeVersionId() !== entry.baseVersionId
  );

  const touch = (modelKey: string, entry: Entry): void => {
    models.delete(modelKey);
    models.set(modelKey, entry);
  };

  /**
   * Cap retained clean, unattached background models so browsing dozens of
   * files in the Files tab does not hold unbounded Monaco tokenization state.
   * Dirty models and any model currently attached to an editor are never evicted.
   */
  const evictOverflowCleanModels = (protectedKey: string): void => {
    let cleanCount = 0;
    for (const [key, entry] of models) {
      if (entry.model.isDisposed()) {
        models.delete(key);
        continue;
      }
      if (!isEntryDirty(entry)) cleanCount += 1;
    }
    if (cleanCount <= maxCleanModels) return;
    for (const [key, entry] of models) {
      if (cleanCount <= maxCleanModels) break;
      if (key === protectedKey) continue;
      if (isEntryDirty(entry)) continue;
      const attached = typeof entry.model.isAttachedToEditor === "function" && entry.model.isAttachedToEditor();
      if (attached) continue;
      models.delete(key);
      safeDispose(entry.model);
      cleanCount -= 1;
    }
  };

  return {
    /**
     * Return the cached model for `modelKey`, creating it from `content` on first
     * use. An already-cached model is returned untouched (it holds the live
     * edited buffer); only its language is re-applied in place when it changes.
     */
    getOrCreate(
      monaco: typeof Monaco,
      modelKey: string,
      content: string,
      languageId: string,
      owner?: "local" | "remote",
    ): Monaco.editor.ITextModel {
      const existing = models.get(modelKey);
      if (existing && !existing.model.isDisposed()) {
        setLanguage(monaco, existing, languageId);
        touch(modelKey, existing);
        return existing.model;
      }
      const model = monaco.editor.createModel(content, languageId);
      const version = model.getAlternativeVersionId();
      const entry: Entry = { model, languageId, baseVersionId: version, baseText: content, localBase: owner === "local", localVersions: [] };
      if (entry.localBase) rememberLocalVersion(entry, version);
      models.set(modelKey, entry);
      evictOverflowCleanModels(modelKey);
      return model;
    },

    /**
     * Refresh an already-open clean model from disk. Dirty models are left alone
     * so external file events cannot clobber unsaved editor text.
     */
    refreshClean(
      monaco: typeof Monaco,
      modelKey: string,
      content: string,
      languageId: string,
      owner?: "local" | "remote",
    ): boolean {
      const entry = models.get(modelKey);
      if (!entry || entry.model.isDisposed()) return false;
      setLanguage(monaco, entry, languageId);
      if (entry.model.getAlternativeVersionId() !== entry.baseVersionId) return false;
      if (entry.model.getValue() !== content) {
        // Monaco notifies every attached editor synchronously, including splits.
        entry.refreshing = true;
        try {
          entry.model.setValue(content);
          entry.localVersions.length = 0;
          entry.baseVersionId = entry.model.getAlternativeVersionId();
        } finally {
          entry.refreshing = false;
        }
      }
      entry.baseText = content;
      entry.localBase = owner === "local";
      if (entry.localBase) rememberLocalVersion(entry, entry.model.getAlternativeVersionId());
      entry.localDraft = undefined;
      return true;
    },

    /** Capture the edit before a debounce, rebind or tab remap can change its owner. */
    noteEdit(modelKey: string, owner: "local" | "remote", fromHistory = false): void {
      const entry = models.get(modelKey);
      if (!entry) return;
      // Undo/redo can bring back remote edits even after a clean local reload
      // when the two copies had identical text and Monaco kept the undo stack.
      if (!isEntryDirty(entry)) {
        entry.localDraft = undefined;
        return;
      }
      const version = entry.model.getAlternativeVersionId();
      entry.localDraft = entry.localBase && owner === "local"
        && (fromHistory ? isLocalVersion(entry, version) : entry.localDraft !== false);
      if (entry.localDraft && !fromHistory) rememberLocalVersion(entry, version);
    },

    localDraftText(modelKey: string): string | null {
      const entry = models.get(modelKey);
      return entry?.localBase && entry.localDraft && isEntryDirty(entry) ? entry.model.getValue() : null;
    },

    /** The exact model matters: closing and reopening a tab reuses its key. */
    current(modelKey: string): Readonly<Entry> | null {
      const entry = models.get(modelKey);
      return entry && !entry.model.isDisposed() ? entry : null;
    },

    /** Undoing to the old baseline cannot make an unconfirmed write safe to evict or reload. */
    markSaving(modelKey: string, expected: string, text: string, order: EditorSaveOrder): void {
      const entry = models.get(modelKey);
      if (!entry) return;
      entry.baseVersionId = null;
      entry.baseText = expected;
      entry.pending = { text, order };
    },

    /** Only the version actually sent is clean. Typing during a write stays dirty. */
    markSaved(modelKey: string, version: number, text: string, owner?: "local" | "remote"): void {
      const entry = models.get(modelKey);
      if (entry && !entry.model.isDisposed()) {
        entry.pending = undefined;
        entry.baseVersionId = version;
        entry.baseText = text;
        entry.localBase = owner === "local";
        if (entry.localBase) rememberLocalVersion(entry, version);
        if (!isEntryDirty(entry)) entry.localDraft = undefined;
        else if (!entry.localBase) entry.localDraft = false;
      }
    },

    /** True when the buffer has unsaved edits relative to the last save baseline. */
    isDirty(modelKey: string): boolean {
      const entry = models.get(modelKey);
      if (!entry || entry.model.isDisposed()) return false;
      return entry.model.getAlternativeVersionId() !== entry.baseVersionId;
    },

    /** Current buffer text, or null when no model exists for the key. */
    getValue(modelKey: string): string | null {
      const entry = models.get(modelKey);
      if (!entry || entry.model.isDisposed()) return null;
      return entry.model.getValue();
    },

    has(modelKey: string): boolean {
      const entry = models.get(modelKey);
      return Boolean(entry && !entry.model.isDisposed());
    },

    /**
     * Move a cached model to a new key (tab-id remap). The live buffer, undo
     * stack, and dirty baseline follow the new key. When the new key already
     * holds a live model — the remap collision case, where the stale tab was
     * dropped in favor of an authoritative one — the old entry is disposed.
     */
    rekey(oldKey: string, newKey: string): void {
      if (oldKey === newKey) return;
      const entry = models.get(oldKey);
      if (!entry) return;
      models.delete(oldKey);
      const existing = models.get(newKey);
      if (existing && !existing.model.isDisposed()) {
        // Collision: keep whichever buffer holds unsaved edits.
        const entryDirty = !entry.model.isDisposed()
          && entry.model.getAlternativeVersionId() !== entry.baseVersionId;
        const existingDirty = existing.model.getAlternativeVersionId() !== existing.baseVersionId;
        if (entryDirty && !existingDirty) {
          safeDispose(existing.model);
          models.set(newKey, entry);
        } else {
          safeDispose(entry.model);
        }
        return;
      }
      models.set(newKey, entry);
    },

    dispose(modelKey: string): void {
      const entry = models.get(modelKey);
      if (!entry) return;
      models.delete(modelKey);
      safeDispose(entry.model);
    },

    disposeAll(): void {
      for (const entry of models.values()) {
        safeDispose(entry.model);
      }
      models.clear();
    },

    /** Number of live cached models — used by tests to assert no leaks. */
    size(): number {
      return models.size;
    },
  };
}

export type MonacoModelRegistry = ReturnType<typeof createMonacoModelRegistry>;
