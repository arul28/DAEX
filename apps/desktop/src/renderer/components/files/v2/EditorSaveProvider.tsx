import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useState, type ReactNode } from "react";
import { copyTextToClipboard } from "../../../lib/launchPromptClipboard";
import { Banner } from "../../ui/notice";
import type { MonacoModelRegistry } from "../monacoModelRegistry";
import { createEditorSaves, type SaveNotice, type SaveTarget } from "./editorSaves";
import type { PinnedFilesApi } from "./pinnedFilesApi";

const SaveContext = createContext<((target: SaveTarget) => Promise<void>) | null>(null);
const ignoreDirty = () => {};

export function useEditorSave() {
  const save = useContext(SaveContext);
  if (!save) throw new Error("An editor needs its workbench save provider.");
  return save;
}

function SaveWarning({ notice }: { notice: SaveNotice }) {
  const [copied, setCopied] = useState<boolean | null>(null);
  return (
    <Banner layout="inline" model={{
      id: "editor-save",
      tone: "warning",
      report: false,
      title: <span data-ph-mask="">{notice.path} · {notice.message}</span>,
      actions: [
        { label: notice.waiting ? "Retry now" : "Check again", onClick: notice.retry },
        {
          label: copied === null ? "Copy edits" : copied ? "Copied" : "Copy failed",
          onClick: async () => {
            const text = notice.copyText();
            setCopied(!!text && await copyTextToClipboard(text));
          },
        },
        { label: notice.waiting ? "Stop retrying" : "Dismiss", onClick: notice.cancel },
      ],
    }} />
  );
}

export function EditorSaveProvider({ files, registry, onDirtyChange = ignoreDirty, online, children }: {
  files: PinnedFilesApi;
  registry: MonacoModelRegistry;
  onDirtyChange?: (id: string, dirty: boolean) => void;
  online?: boolean;
  children: ReactNode;
}) {
  const [notices, setNotices] = useState<SaveNotice[]>([]);
  const saves = useMemo(() => createEditorSaves(files, registry, onDirtyChange, setNotices),
    [files, registry, onDirtyChange]);
  useLayoutEffect(() => () => saves.dispose(), [saves]);
  useEffect(() => {
    if (online) saves.wake();
  }, [online, saves]);
  const waiting = notices.some((notice) => notice.waiting);
  useEffect(() => {
    if (!waiting) return;
    window.addEventListener("online", saves.wake);
    window.addEventListener("focus", saves.wake);
    return () => {
      window.removeEventListener("online", saves.wake);
      window.removeEventListener("focus", saves.wake);
    };
  }, [waiting, saves]);

  return (
    <SaveContext.Provider value={saves.save}>
      <div className="flex h-full min-h-0 flex-col">
        {notices.map((notice) => <SaveWarning key={notice.tabId} notice={notice} />)}
        <div className="min-h-0 flex-1">{children}</div>
      </div>
    </SaveContext.Provider>
  );
}
