import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useState, type ReactNode } from "react";
import type { FilesWorkspace } from "../../../../shared/types";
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

function SaveWarning({ notice, workspace }: { notice: SaveNotice; workspace?: FilesWorkspace }) {
  const [feedback, setFeedback] = useState<string | null>(null);
  useEffect(() => {
    if (!feedback) return;
    const timer = setTimeout(() => setFeedback(null), 1500);
    return () => clearTimeout(timer);
  }, [feedback]);
  return (
    <Banner layout="inline" model={{
      id: "editor-save",
      tone: "warning",
      report: false,
      title: <span data-ph-mask="">{workspace ? workspace.name + " / " : ""}{notice.path} · {notice.message}</span>,
      actions: [
        { label: notice.waiting ? "Retry now" : "Check again", onClick: notice.retry },
        {
          label: feedback ?? "Copy edits",
          onClick: async () => {
            const text = notice.copyText();
            if (text === null) return;
            if (!text) return setFeedback("No text to copy");
            setFeedback(await copyTextToClipboard(text) ? "Copied" : "Copy failed");
          },
        },
        { label: notice.waiting ? "Stop retrying" : "Dismiss", onClick: notice.cancel },
      ],
    }} />
  );
}

export function EditorSaveProvider({ files, workspaces, registry, onDirtyChange = ignoreDirty, online, children }: {
  files: PinnedFilesApi;
  workspaces?: readonly FilesWorkspace[];
  registry: MonacoModelRegistry;
  onDirtyChange?: (id: string, dirty: boolean) => void;
  online?: boolean;
  children: ReactNode;
}) {
  const [notices, setNotices] = useState<SaveNotice[]>([]);
  const saves = useMemo(() => createEditorSaves(files, registry, onDirtyChange, setNotices),
    [files, registry, onDirtyChange]);
  useLayoutEffect(() => {
    saves.activate();
    return () => saves.dispose();
  }, [saves]);
  useLayoutEffect(() => saves.setOnline(online !== false), [online, saves]);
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
        {notices.length > 0 && (
          <div className="max-h-[40%] shrink-0 overflow-y-auto">
            {notices.map((notice) => (
              <SaveWarning key={notice.tabId} notice={notice} workspace={workspaces?.find((ws) => ws.id === notice.workspaceId)} />
            ))}
          </div>
        )}
        <div className="min-h-0 flex-1">{children}</div>
      </div>
    </SaveContext.Provider>
  );
}
