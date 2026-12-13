import { useEffect, useState } from "react";
import { Folder } from "@phosphor-icons/react";
import { getProjectIconFromCache, setProjectIconCache } from "../../lib/projectIconCache";

/**
 * A project's icon in a menu row: the one given, else the folder's own icon
 * (read once and cached), else a folder. Shared by Home's project picker and
 * the quick prompt's project menu.
 */
export function ProjectGlyph({ iconDataUrl, rootPath }: { iconDataUrl: string | null; rootPath: string | null }) {
  const [icon, setIcon] = useState<string | null>(() => (rootPath ? getProjectIconFromCache(rootPath)?.dataUrl ?? null : null));
  useEffect(() => {
    const cached = rootPath ? getProjectIconFromCache(rootPath) : null;
    setIcon(cached?.dataUrl ?? null);
    const resolveIcon = window.ade?.project?.resolveIcon;
    if (iconDataUrl || !rootPath || cached || !resolveIcon) return undefined;
    let cancelled = false;
    void resolveIcon(rootPath).then((next) => {
      setProjectIconCache(rootPath, next);
      if (!cancelled) setIcon(next.dataUrl);
    }, () => undefined);
    return () => {
      cancelled = true;
    };
  }, [iconDataUrl, rootPath]);
  const src = iconDataUrl ?? icon;
  return (
    <span aria-hidden className="inline-flex h-4 w-4 shrink-0 items-center justify-center">
      {src
        ? <img src={src} alt="" draggable={false} className="h-[15px] w-[15px] rounded-[3px] object-contain" />
        : <Folder size={14} className="text-muted-fg" />}
    </span>
  );
}
