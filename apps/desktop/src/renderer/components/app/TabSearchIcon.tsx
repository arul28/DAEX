import { useEffect, useRef, useState } from "react";
import { Folder } from "@phosphor-icons/react";
import { getProjectIconFromCache, publishProjectIcon, subscribeProjectIcon } from "../../lib/projectIconCache";
import type { OpenTabRow } from "./useOpenTabSearch";

export function TabSearchIcon({ row }: { row: OpenTabRow }) {
  return <Icon key={row.copyKey ?? row.key} root={row.iconRoot} icon={row.icon} />;
}

function Icon({ root, icon }: { root?: string; icon?: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [local, setLocal] = useState(() => root ? getProjectIconFromCache(root) : undefined);
  const [failed, setFailed] = useState<string>();
  const url = root ? local?.dataUrl : icon;

  useEffect(() => {
    if (!root) return;
    return subscribeProjectIcon(root, () => setLocal(getProjectIconFromCache(root)));
  }, [root]);

  // A restored tab may never have been in front. Resolve only visible local
  // icons, using the same allowlisted lookup and cache as the tab strip.
  useEffect(() => {
    if (!root || local || !ref.current) return;
    let cancelled = false;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry?.isIntersecting) return;
      observer.disconnect();
      const cached = getProjectIconFromCache(root);
      if (cached) {
        setLocal(cached);
        return;
      }
      void window.ade.project.resolveIcon(root).then((result) => {
        if (!cancelled && !getProjectIconFromCache(root)) publishProjectIcon(root, result);
      }).catch(() => {});
    });
    observer.observe(ref.current);
    return () => {
      cancelled = true;
      observer.disconnect();
    };
  }, [root, local]);

  return (
    <span ref={ref} className="inline-flex size-4 shrink-0 items-center justify-center" aria-hidden>
      {url && url !== failed
        ? <img src={url} alt="" className="size-4 rounded-[4px] object-contain" onError={() => setFailed(url)} />
        : <Folder size={16} className="text-fg/50" />}
    </span>
  );
}
