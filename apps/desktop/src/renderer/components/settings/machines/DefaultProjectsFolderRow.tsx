import { useEffect, useState } from "react";
import { FolderSimple } from "@phosphor-icons/react";
import { ProjectFolderPicker } from "../../projects/ProjectFolderPicker";
import { MiddleTruncatedPath, welcomeDisplayPath } from "../../projects/projectPathText";

export function DefaultProjectsFolderRow({ machineName, targetId, online }: {
  machineName: string;
  targetId: string | null;
  online: boolean;
}) {
  const [folder, setFolder] = useState("");
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  useEffect(() => {
    if (!online) return;
    let stale = false;
    const refresh = () => {
      const getDefaultFolder = window.ade?.projects?.getDefaultFolder;
      if (!getDefaultFolder) {
        if (!stale) setError(true);
        return;
      }
      void getDefaultFolder(targetId).then((value) => {
        if (!stale) { setFolder(value); setError(false); }
      }, () => { if (!stale) setError(true); });
    };
    refresh();
    window.addEventListener("focus", refresh);
    return () => { stale = true; window.removeEventListener("focus", refresh); };
  }, [online, targetId]);
  const save = async (dir: string | null) => {
    const setDefaultFolder = window.ade?.projects?.setDefaultFolder;
    if (!setDefaultFolder) { setError(true); return; }
    setBusy(true);
    try { setFolder(await setDefaultFolder(dir, targetId)); setError(false); }
    catch { setError(true); }
    finally { setBusy(false); }
  };
  return <section className="ade-mx-group">
    <h2 className="kit-eyebrow ade-mx-group-title">Default projects folder</h2>
    <div className="ade-mx-group-rows">
      <div className="flex min-w-0 flex-wrap items-center gap-2 p-3 text-xs">
        <FolderSimple size={15} />
        <span className="min-w-0 flex-1 font-mono">
          {!online ? "Offline" : folder ? <MiddleTruncatedPath path={welcomeDisplayPath(folder)} title={folder} /> : error ? "Folder unavailable" : "Checking..."}
        </span>
        <button type="button" className="kit-btn kit-btn-ghost" data-size="sm" disabled={!online || busy} onClick={() => void save(null)}>Reset to default</button>
        <button type="button" className="kit-btn" data-size="sm" disabled={!online || busy} onClick={() => setOpen(true)}>Change</button>
      </div>
      <p role="status" className="px-3 pb-3 text-xs text-[color:var(--kit-text-2)]">
        {error ? "Check this computer and folder permissions." : "New projects and downloads go here. Existing projects stay where they are."}
      </p>
    </div>
    <ProjectFolderPicker open={open && online} onOpenChange={setOpen} initialPath={folder || "~"} machineName={machineName} targetId={targetId} onSelect={(dir) => void save(dir)} />
  </section>;
}
