import { useEffect, useState } from "react";
import { FolderSimple } from "@phosphor-icons/react";
import { ProjectFolderPicker } from "../../projects/ProjectFolderPicker";
import { MiddleTruncatedPath, welcomeDisplayPath } from "../../projects/projectPathText";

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
    <section className="ade-mx-group">
      <h2 className="kit-eyebrow ade-mx-group-title">Default projects folder</h2>
      <div className="ade-mx-group-rows">
        <div className="ade-mx-srow">
          <span className="ade-mx-srow-icon" aria-hidden>
            <FolderSimple size={15} />
          </span>
          <span className="ade-mx-srow-text">
            <span className="ade-mx-srow-title font-mono">
              {!online
                ? "Offline"
                : folder
                  ? <MiddleTruncatedPath path={welcomeDisplayPath(folder)} title={folder} />
                  : error
                    ? "Folder unavailable"
                    : "Checking..."}
            </span>
            <span className="ade-mx-srow-value" role="status">
              {error
                ? "Check this computer and folder permissions."
                : "New projects and downloads go here. Existing projects stay where they are."}
            </span>
          </span>
          <span className="ade-mx-srow-control">
            <button
              type="button"
              className="kit-btn kit-btn-ghost"
              data-size="sm"
              title="Reset to default"
              aria-label="Reset to default folder"
              disabled={!online || busy}
              onClick={() => void save(null)}
            >
              Reset
            </button>
            <button
              type="button"
              className="kit-btn"
              data-size="sm"
              disabled={!online || busy}
              onClick={() => setOpen(true)}
            >
              Change
            </button>
          </span>
        </div>
      </div>
      <ProjectFolderPicker
        open={open && online}
        onOpenChange={setOpen}
        initialPath={folder || "~"}
        machineName={machineName}
        targetId={targetId}
        onSelect={(dir) => void save(dir)}
      />
    </section>
  );
}
