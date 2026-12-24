import { useEffect, useState } from "react";
import { ProjectFolderPicker } from "../../projects/ProjectFolderPicker";
import { MiddleTruncatedPath, welcomeDisplayPath } from "../../projects/projectPathText";
import { ModernRow } from "../primitives";

export function DefaultProjectsFolderRow({
  machineName,
  targetId,
  online,
}: {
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
        if (!stale) {
          setFolder(value);
          setError(false);
        }
      }, () => {
        if (!stale) setError(true);
      });
    };
    refresh();
    window.addEventListener("focus", refresh);
    return () => {
      stale = true;
      window.removeEventListener("focus", refresh);
    };
  }, [online, targetId]);

  const save = async (dir: string | null) => {
    const setDefaultFolder = window.ade?.projects?.setDefaultFolder;
    if (!setDefaultFolder) {
      setError(true);
      return;
    }
    setBusy(true);
    try {
      setFolder(await setDefaultFolder(dir, targetId));
      setError(false);
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <ModernRow
        title="New projects go in"
        hint={(
          <span role="status">
            {!online ? "Offline"
              : error ? "Couldn't read the folder. Check this computer and the folder's permissions."
                : folder ? <span className="font-mono"><MiddleTruncatedPath path={welcomeDisplayPath(folder)} title={folder} /></span>
                  : "Checking…"}
          </span>
        )}
        control={(
          <>
            <button type="button" className="ade-modern-btn" data-variant="ghost" aria-label="Reset to the default folder" disabled={!online || busy} onClick={() => void save(null)}>
              Reset
            </button>
            <button type="button" className="ade-modern-btn" disabled={!online || busy} onClick={() => setOpen(true)}>
              Change
            </button>
          </>
        )}
      />
      <ProjectFolderPicker
        open={open && online}
        onOpenChange={setOpen}
        initialPath={folder || "~"}
        machineName={machineName}
        targetId={targetId}
        onSelect={(dir) => void save(dir)}
      />
    </>
  );
}
