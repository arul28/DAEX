import React from "react";
import { useLocation } from "react-router-dom";
import { SettingsSegmented } from "../primitives";
import { ArchiveSection } from "../ArchiveSection";
import { RecentlyDeletedSection } from "../RecentlyDeletedSection";
import { decodeSettingsHash } from "../settingsHash";
import { resolveSettingsHash } from "../settingsManifest";

type View = "deleted" | "archived";

const VIEWS = [
  { value: "deleted", label: "Recently deleted" },
  { value: "archived", label: "Archived" },
] as const satisfies ReadonlyArray<{ value: View; label: string }>;

/**
 * Settings › Deleted & Archived: what you deleted or archived, from every
 * computer with a copy of the project, each with Restore. Each list reads every
 * copy itself (`useEveryCopyRead`), so the page has no machine scope and loads
 * no disk sizes or health.
 */
export function DeletedArchivedPage() {
  const { hash, key } = useLocation();
  const linked = hash ? resolveSettingsHash(decodeSettingsHash(hash))?.id : undefined;
  const target: View | null = linked === "archive.items" ? "archived" : linked === "storage.recentlyDeleted" ? "deleted" : null;
  const [view, setView] = React.useState<View>(target ?? "deleted");
  // `key`: the same link again goes back to its list.
  React.useEffect(() => {
    if (target) setView(target);
  }, [target, key]);
  return (
    <div className="ade-settings-stack">
      <div><SettingsSegmented value={view} options={VIEWS} ariaLabel="Deleted or archived" onChange={setView} /></div>
      {view === "archived" ? <ArchiveSection /> : <RecentlyDeletedSection />}
    </div>
  );
}
